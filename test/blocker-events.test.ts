import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LinkedPull } from "../src/codehost/codehost.js";
import { EventBus } from "../src/events/bus.js";
import { appendBudget } from "../src/github/budget.js";
import { ticketFromParts } from "../src/github/refs.js";
import { type BlockerPass, blockerEvents } from "../src/pipeline/blocker-events.js";
import { Clerk, type ClerkDeps } from "../src/pipeline/clerk.js";
import { ClerkStateStore, emptyState } from "../src/pipeline/state.js";
import { formatTicketRef, parseChangeRef, parseTicketRef, type TicketRef } from "../src/refs.js";
import type { Ticket, Track } from "../src/tickets/model.js";
import type { TicketStatus } from "../src/tickets/status.js";
import { DEFAULT_SWITCHES, type TrackEntry } from "../src/tracks/registry.js";
import { FakeClock, tempDir } from "./helpers.js";

const DAY_MS = 24 * 60 * 60_000;
/** The tracks: tickets o/r#2 to #5 are A's, o/r#7 and up B's. */
const [A, B] = ["o/a#1", "o/b#1"] as const;

/** A ticket as a test changes it between runs. `by` lists its blockers; the world's `gone` holds the ones that closed. */
interface Fake {
  status: TicketStatus;
  by: Array<string | TicketRef>;
  closed?: boolean;
  unread?: number;
  problem?: string;
  labels?: string[];
}

interface FakeTrack {
  tickets: Record<string, Fake>;
  paused?: boolean;
  closed?: boolean;
  /** How its read goes: from the tracker unless set. */
  read?: "fails" | "cached";
}

/** A clerk over tracks held in memory, with the real event log and state file. */
async function world(tracks: Record<string, FakeTrack>) {
  const dir = await tempDir();
  const clock = new FakeClock();
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const state = new ClerkStateStore(join(dir, "clerk.json"));
  /** The issues that closed, as blockers show it. */
  const gone = new Set<string>();
  const host = { down: false, linked: [] as LinkedPull[] };
  const reads: string[] = [];

  const ticketOf = (ref: string, fake: Fake): Ticket => ({
    ref: parseTicketRef(ref),
    title: ref,
    url: "",
    closed: fake.closed ?? false,
    status: fake.status,
    ...(fake.problem !== undefined ? { statusProblem: fake.problem } : {}),
    labels: fake.labels ?? [],
    blockedBy: fake.by.map((b) => (typeof b === "string" ? parseTicketRef(b) : b)).map((blocker) => ({ ref: blocker, closed: gone.has(formatTicketRef(blocker)) })),
    blockersUnread: fake.unread ?? 0,
    askBeforeMerge: false,
  });
  const trackOf = (name: string, fake: FakeTrack): Track => ({
    ref: parseTicketRef(name),
    title: name,
    url: "",
    closed: fake.closed ?? false,
    labelled: true,
    tickets: Object.entries(fake.tickets).map(([ref, t]) => ticketOf(ref, t)),
    ticketsTruncated: false,
    fetchedAt: "",
  });
  const entryOf = (name: string, fake: FakeTrack): TrackEntry => ({
    ref: parseTicketRef(name),
    addedAt: new Date(0).toISOString(),
    // No ready floor, so its event does not mix with the ones under test.
    switches: { ...DEFAULT_SWITCHES, paused: fake.paused ?? false, readyFloor: 0 },
    gateSources: {} as TrackEntry["gateSources"],
  });

  const deps: ClerkDeps = {
    tracks: {
      readTrustedConversation: () => Promise.reject(new Error("not in tests")),
      read: async (ref) => {
        const name = formatTicketRef(ref);
        reads.push(name);
        const fake = tracks[name];
        if (fake === undefined || fake.read === "fails") throw new Error("GitHub is down");
        return { track: trackOf(name, fake), fresh: fake.read !== "cached" };
      },
      readTicket: async () => {
        throw new Error("not in tests");
      },
      setStatus: async () => {},
      readBrief: async () => {
        throw new Error("no brief is read here");
      },
      readResult: async () => undefined,
    },
    registry: { list: async () => Object.entries(tracks).map(([name, fake]) => entryOf(name, fake)) },
    sessions: { list: async () => [] } as unknown as ClerkDeps["sessions"],
    events,
    pulls: {
      linked: async () => host.linked,
      merge: async () => {},
      closeIssue: async () => {},
      viewer: async () => {
        if (host.down) throw new Error("Bad credentials");
        return "owner";
      },
      body: async () => "",
    },
    state,
    stateDir: dir,
    clock,
    budgetGuardPercent: 20,
  };
  /** Runs the clerk once, 10 minutes after the last run. */
  const run = async (dryRun = false) => {
    clock.advance(10 * 60_000);
    return new Clerk({ ...deps, dryRun }).run();
  };
  /** The two kinds of events in a track's log, as [type, ticket, detail]. */
  const log = async (track: string) =>
    (await events.read(parseTicketRef(track))).filter((e) => e.type === "blocker-unbriefed" || e.type === "held-unblocked").map((e) => [e.type, e.ticket, e.detail]);
  const told = async (track: string) => (await log(track)).map((e) => e[1]);
  const keys = async () => Object.keys((await state.read()).sent).filter((k) => /^(blocker-unbriefed|held-waits):/.test(k)).sort();
  /** The named ticket, to change before the next run. */
  const ticket = (ref: string): Fake => {
    const found = Object.values(tracks).flatMap((t) => Object.entries(t.tickets)).find(([r]) => r === ref);
    if (found === undefined) throw new Error(`no ticket ${ref}`);
    return found[1];
  };
  const track = (name: string): FakeTrack => {
    const found = tracks[name];
    if (found === undefined) throw new Error(`no track ${name}`);
    return found;
  };
  return { dir, clock, events, state, gone, host, reads, run, log, told, keys, ticket, track };
}

const newTicket = (by: Fake["by"] = [], fields: Partial<Fake> = {}): Fake => ({ status: "new", by, ...fields });
const held = (by: Fake["by"], fields: Partial<Fake> = {}): Fake => ({ status: "held", by, ...fields });

const unbriefed = (ref: string, blocks: string, track: string, waiting = "1 open ticket waits on it") =>
  ["blocker-unbriefed", ref, `${ref} has no brief yet and blocks ${blocks} on track ${track}; ${waiting}. Brief it before tickets that are not urgent`];
const unblocked = (ref: string, blockers: string) =>
  ["held-unblocked", ref, `${ref} is held and nothing blocks it any more: ${blockers} closed. Set it back to ready, or to review when it has a PR, or record why it stays held`];

describe("blocker-unbriefed", () => {
  /** o/r#7 on track B waits on the new ticket o/r#2 on track A. */
  const waiting = () => world({ [A]: { tickets: { "o/r#2": newTicket() } }, [B]: { tickets: { "o/r#7": newTicket(["o/r#2"]) } } });

  it("tells the blocker's own manager once, across tracks", async () => {
    const w = await waiting();
    await w.run();
    await w.run();
    expect(await w.log(A)).toEqual([["blocker-unbriefed", "o/r#2", "o/r#2 has no brief yet and blocks o/r#7 on track o/b#1; 1 open ticket waits on it. Brief it before tickets that are not urgent"]]);
    expect(await w.log(B)).toEqual([]);
  });

  it("counts a chain, and names the ticket that waits directly", async () => {
    const w = await world({ [A]: { tickets: { "o/r#4": newTicket(["o/r#3"]), "o/r#3": newTicket(["o/r#2"]), "o/r#2": newTicket() } } });
    await w.run();
    expect(await w.log(A)).toEqual([unbriefed("o/r#3", "o/r#4", A), unbriefed("o/r#2", "o/r#3", A, "2 open tickets wait on it")]);
  });

  it("names and counts no ticket on a paused track", async () => {
    const w = await world({ "o/p#1": { tickets: { "o/r#6": newTicket(["o/r#2"]) }, paused: true }, [A]: { tickets: { "o/r#2": newTicket() } }, [B]: { tickets: { "o/r#7": newTicket(["o/r#2"]) } } });
    await w.run();
    expect(await w.log(A)).toEqual([unbriefed("o/r#2", "o/r#7", B)]);
  });

  it("does not name the blocker itself when it also waits on itself", async () => {
    const w = await world({ [A]: { tickets: { "o/r#2": newTicket(["o/r#2"]), "o/r#3": newTicket(["o/r#2"], { status: "ready" }) } } });
    await w.run();
    expect(await w.log(A)).toEqual([unbriefed("o/r#2", "o/r#3", A)]);
  });

  it("is sent again once the ticket was briefed and is new again", async () => {
    const w = await waiting();
    await w.run();
    w.ticket("o/r#2").status = "ready";
    await w.run();
    w.ticket("o/r#2").status = "new";
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#2", "o/r#2"]);
  });

  it("is sent again once a run saw nothing waiting on it", async () => {
    const w = await waiting();
    await w.run();
    w.ticket("o/r#7").by = [];
    await w.run();
    expect(await w.keys()).toEqual([]);
    w.ticket("o/r#7").by = ["o/r#2"];
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#2", "o/r#2"]);
  });

  it("forgets a blocker that left every track", async () => {
    const w = await waiting();
    await w.run();
    delete w.track(A).tickets["o/r#2"];
    w.ticket("o/r#7").by = [];
    await w.run();
    expect(await w.keys()).toEqual([]);
  });

  it("is not sent again when a second ticket starts to wait, or the named one closes while another waits", async () => {
    const w = await waiting();
    await w.run();
    w.track(B).tickets["o/r#8"] = newTicket(["o/r#2"]);
    await w.run();
    Object.assign(w.ticket("o/r#7"), { closed: true, status: "done" });
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#2"]);
  });

  it.each<[string, (w: Awaited<ReturnType<typeof waiting>>) => void]>([
    ["is not new", (w) => void (w.ticket("o/r#2").status = "ready")],
    ["is closed", (w) => void Object.assign(w.ticket("o/r#2"), { closed: true, status: "done" })],
    ["is urgent", (w) => void (w.ticket("o/r#2").labels = ["klyro:urgent"])],
    ["is on a paused track", (w) => void (w.track(A).paused = true)],
    ["is on a closed track", (w) => void (w.track(A).closed = true)],
    ["blocks only a closed ticket", (w) => void Object.assign(w.ticket("o/r#7"), { closed: true, status: "done" })],
    ["blocks only a ticket on a paused track", (w) => void (w.track(B).paused = true)],
  ])("is not sent for a blocker that %s", async (_, change) => {
    const w = await waiting();
    change(w);
    await w.run();
    expect([await w.log(A), await w.log(B)]).toEqual([[], []]);
  });

  it("keeps an urgent label from sending it and from forgetting it", async () => {
    const w = await waiting();
    await w.run();
    w.ticket("o/r#2").labels = ["klyro:urgent"];
    await w.run();
    w.ticket("o/r#2").labels = [];
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#2"]);
  });

  it("is not sent again when the blocker's own track is paused and resumed", async () => {
    const w = await waiting();
    await w.run();
    w.track(A).paused = true;
    await w.run();
    // Also when nothing waits on it meanwhile.
    w.ticket("o/r#7").by = [];
    await w.run();
    w.ticket("o/r#7").by = ["o/r#2"];
    w.track(A).paused = false;
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#2"]);
  });

  it("is sent again when the only waiting ticket's track is paused and resumed", async () => {
    const w = await waiting();
    await w.run();
    w.track(B).paused = true;
    await w.run();
    w.track(B).paused = false;
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#2", "o/r#2"]);
  });

  it("is sent again for a blocker seen ready while its track was paused", async () => {
    const w = await waiting();
    await w.run();
    Object.assign(w.track(A), { paused: true });
    w.ticket("o/r#2").status = "ready";
    await w.run();
    w.ticket("o/r#2").status = "new";
    w.track(A).paused = false;
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#2", "o/r#2"]);
  });

  it.each(["fails", "cached"] as const)("is not sent again after a run whose read of the waiting ticket's track %s", async (read) => {
    const w = await waiting();
    await w.run();
    w.track(B).read = read;
    await w.run();
    delete w.track(B).read;
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#2"]);
  });

  it("still forgets in a run under the budget guard that read every track", async () => {
    const w = await waiting();
    // The guard skips this ticket's PRs, so the run did not read everything.
    w.track(B).tickets["o/r#8"] = { status: "working", by: [] };
    await w.run();
    w.ticket("o/r#7").by = [];
    appendBudget(w.dir, { src: "client", cmd: "klyro", resource: "graphql", used: 4900, remaining: 100, limit: 5000, reset: Math.floor(w.clock.now() / 1000) + 3000 }, w.clock.now());
    expect((await w.run()).notes.join("\n")).toContain("read only tickets with an open PR");
    expect(await w.keys()).toEqual([]);
  });

  it("ends at a dependency cycle, with one event per ticket", async () => {
    const w = await world({ [A]: { tickets: { "o/r#2": newTicket(["o/r#4"]), "o/r#3": newTicket(["o/r#2"]), "o/r#4": newTicket(["o/r#3"]) } } });
    await w.run();
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#2", "o/r#3", "o/r#4"]);
  });

  it("waits for the labels of a blocker whose status is not clear", async () => {
    const w = await waiting();
    w.ticket("o/r#2").problem = "two status labels";
    await w.run();
    expect(await w.log(A)).toEqual([]);
    delete w.ticket("o/r#2").problem;
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#2"]);
    // Told already: a problem that comes and goes does not tell it again, however long it stays.
    w.ticket("o/r#2").problem = "two status labels";
    for (let day = 0; day < 40; day += 1) {
      w.clock.advance(DAY_MS);
      await w.run();
    }
    delete w.ticket("o/r#2").problem;
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#2"]);
  });
});

describe("held-unblocked", () => {
  /** o/r#5 on track A is held and waits on `by`. */
  const waiting = (by: Fake["by"] = ["o/r#9"]) => world({ [A]: { tickets: { "o/r#5": held(by) } }, [B]: { tickets: {} } });

  it("tells the ticket's manager once when its only open blocker closed", async () => {
    const w = await waiting();
    await w.run();
    expect(await w.log(A)).toEqual([]);
    w.gone.add("o/r#9");
    await w.run();
    await w.run();
    expect(await w.log(A)).toEqual([["held-unblocked", "o/r#5", "o/r#5 is held and nothing blocks it any more: o/r#9 closed. Set it back to ready, or to review when it has a PR, or record why it stays held"]]);
    expect(await w.log(B)).toEqual([]);
  });

  it("waits until every blocker is closed", async () => {
    const w = await waiting(["o/r#8", "o/r#9"]);
    await w.run();
    w.gone.add("o/r#8");
    await w.run();
    expect(await w.log(A)).toEqual([]);
    w.gone.add("o/r#9");
    await w.run();
    expect(await w.log(A)).toEqual([unblocked("o/r#5", "o/r#8, o/r#9")]);
  });

  it("names 5 blockers at most", async () => {
    const by = [11, 12, 13, 14, 15, 16, 17].map((n) => `o/r#${n}`);
    const w = await waiting(by);
    await w.run();
    for (const ref of by) w.gone.add(ref);
    await w.run();
    expect(await w.log(A)).toEqual([unblocked("o/r#5", "o/r#11, o/r#12, o/r#13, o/r#14, o/r#15 and 2 more")]);
  });

  it.each([["without leaving held", false], ["after ready and held again", true]] as const)("is sent again when the ticket waits again, %s", async (_, leaves) => {
    const w = await waiting();
    await w.run();
    w.gone.add("o/r#9");
    await w.run();
    if (leaves) {
      w.ticket("o/r#5").status = "ready";
      await w.run();
    }
    Object.assign(w.ticket("o/r#5"), held(["o/r#9", "o/r#10"]));
    await w.run();
    w.gone.add("o/r#10");
    await w.run();
    expect(await w.log(A)).toEqual([unblocked("o/r#5", "o/r#9"), unblocked("o/r#5", "o/r#9, o/r#10")]);
  });

  it("is not sent for a ticket never seen held with an open blocker", async () => {
    const w = await waiting();
    w.ticket("o/r#5").status = "ready";
    await w.run();
    w.gone.add("o/r#9");
    w.ticket("o/r#5").status = "held";
    await w.run();
    await w.run();
    expect(await w.log(A)).toEqual([]);
  });

  it("is not sent when the ticket left held first", async () => {
    const w = await waiting();
    await w.run();
    w.ticket("o/r#5").status = "ready";
    await w.run();
    w.gone.add("o/r#9");
    w.ticket("o/r#5").status = "held";
    await w.run();
    expect(await w.log(A)).toEqual([]);
  });

  it("is not sent when the ticket closed", async () => {
    const w = await waiting();
    await w.run();
    Object.assign(w.ticket("o/r#5"), { closed: true, status: "done" });
    w.gone.add("o/r#9");
    await w.run();
    expect(await w.log(A)).toEqual([]);
    expect(await w.keys()).toEqual([]);
  });

  it("is not sent when no blocker is listed any more", async () => {
    const w = await waiting();
    await w.run();
    w.ticket("o/r#5").by = [];
    await w.run();
    expect(await w.log(A)).toEqual([]);
    expect(await w.keys()).toEqual([]);
  });

  it("is not sent while a blocker is unread, and counts an unread one as a wait", async () => {
    const w = await waiting([]);
    w.ticket("o/r#5").unread = 1;
    await w.run();
    w.ticket("o/r#5").by = ["o/r#9"];
    w.gone.add("o/r#9");
    await w.run();
    expect(await w.log(A)).toEqual([]);
    w.ticket("o/r#5").unread = 0;
    await w.run();
    expect(await w.log(A)).toEqual([unblocked("o/r#5", "o/r#9")]);
  });

  it("is not sent for a ticket the clerk holds for a merge answer, nor in the run that lifts that hold", async () => {
    const w = await waiting();
    await w.run();
    expect(await w.keys()).toEqual(["held-waits:o/r#5"]);
    // The clerk takes the hold over while the blocker is open; the wait an earlier run saw is dropped.
    await w.state.write({ ...(await w.state.read()), heldForMerge: { "o/r#5": { at: w.clock.now() } } }, w.clock.now());
    await w.run();
    expect(await w.keys()).toEqual([]);
    w.gone.add("o/r#9");
    await w.run();
    expect(await w.log(A)).toEqual([]);
  });

  it("is not sent in the run that lifts the clerk's hold, whatever an earlier run saw", async () => {
    const w = await waiting();
    await w.run();
    // Both keys at once: only the hold at the start of the run tells, since the merge below removes it.
    await w.state.write({ ...(await w.state.read()), heldForMerge: { "o/r#5": { at: w.clock.now() } } }, w.clock.now());
    w.gone.add("o/r#9");
    const merged = { ref: parseChangeRef("o/r#10"), url: "", state: "merged", draft: false, headSha: "a".repeat(40), headRef: "b", author: "owner", baseRef: "main", defaultBranch: "main", statuses: [], checkRuns: [], checkRunsTruncated: false };
    w.host.linked = [merged as unknown as LinkedPull];
    expect((await w.run()).actions).toContain("move o/r#5 to done");
    expect((await w.state.read()).heldForMerge).toEqual({});
    expect(await w.log(A)).toEqual([]);
    expect(await w.keys()).toEqual([]);
  });

  it.each(["fails", "cached"] as const)("waits for the next full run when the read of its track %s", async (read) => {
    const w = await waiting();
    await w.run();
    w.gone.add("o/r#9");
    w.track(A).read = read;
    await w.run();
    expect(await w.log(A)).toEqual([]);
    delete w.track(A).read;
    await w.run();
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#5"]);
  });

  it("waits for the labels of a held ticket whose status is not clear", async () => {
    const w = await waiting();
    await w.run();
    w.gone.add("o/r#9");
    // Labels that name two statuses read as the first of them, which may not be held.
    Object.assign(w.ticket("o/r#5"), { problem: "two status labels", status: "ready" });
    await w.run();
    expect(await w.log(A)).toEqual([]);
    delete w.ticket("o/r#5").problem;
    w.ticket("o/r#5").status = "held";
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#5"]);
  });

  describe.each(["paused", "closed"] as const)("on a track that is %s", (how) => {
    it("is sent on the first run after it runs again, 40 days later too", async () => {
      const w = await waiting();
      w.track(A)[how] = true;
      await w.run();
      w.gone.add("o/r#9");
      for (let day = 0; day < 40; day += 1) {
        w.clock.advance(DAY_MS);
        await w.run();
      }
      expect(await w.log(A)).toEqual([]);
      w.track(A)[how] = false;
      await w.run();
      await w.run();
      expect(await w.told(A)).toEqual(["o/r#5"]);
    });

    it("is not sent when the ticket left held meanwhile", async () => {
      const w = await waiting();
      w.track(A)[how] = true;
      await w.run();
      w.gone.add("o/r#9");
      w.ticket("o/r#5").status = "ready";
      await w.run();
      w.ticket("o/r#5").status = "held";
      w.track(A)[how] = false;
      await w.run();
      expect(await w.log(A)).toEqual([]);
    });
  });

  it("is sent after a wait of 40 days", async () => {
    const w = await waiting();
    for (let day = 0; day < 40; day += 1) {
      await w.run();
      w.clock.advance(DAY_MS);
    }
    w.gone.add("o/r#9");
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#5"]);
  });

  it("leaves no key of a ticket no run saw for 31 days", async () => {
    const w = await waiting();
    await w.run();
    w.track(A).read = "fails";
    w.clock.advance(29 * DAY_MS);
    await w.run();
    expect(await w.keys()).toEqual(["held-waits:o/r#5"]);
    w.clock.advance(2 * DAY_MS);
    await w.run();
    expect(await w.keys()).toEqual([]);
  });
});

describe("both events", () => {
  /** One of each: o/r#2 blocks o/r#7, and o/r#5 is held behind o/r#9. */
  const both = () =>
    world({ [A]: { tickets: { "o/r#2": newTicket(), "o/r#5": held(["o/r#9"]) } }, [B]: { tickets: { "o/r#7": newTicket(["o/r#2"]) } } });

  it("change no key in a run in which GitHub cannot be reached", async () => {
    const w = await both();
    await w.run();
    const before = (await w.state.read()).sent;
    expect(await w.keys()).toEqual(["blocker-unbriefed:o/r#2", "held-waits:o/r#5"]);
    w.host.down = true;
    w.gone.add("o/r#9");
    await w.run();
    expect((await w.state.read()).sent).toEqual(before);
  });

  it("wait in the outbox when the log cannot be written, and are then written once", async () => {
    const w = await both();
    const append = vi.spyOn(w.events, "append").mockRejectedValueOnce(new Error("disk full"));
    const report = await w.run();
    expect(report.notes).toContain("o/a#1: blocker events could not be written (disk full); retried next run");
    expect((await w.state.read()).outbox).toMatchObject([{ track: A, event: { type: "blocker-unbriefed" } }]);
    expect(await w.log(A)).toEqual([]);
    w.gone.add("o/r#9");
    // The outbox goes out first; then the held ticket's own event fails.
    const real = EventBus.prototype.append.bind(w.events);
    append.mockImplementationOnce(real).mockRejectedValueOnce(new Error("disk full"));
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#2"]);
    await w.run();
    await w.run();
    expect(await w.told(A)).toEqual(["o/r#2", "o/r#5"]);
    expect((await w.state.read()).outbox).toEqual([]);
  });

  it("are neither written nor remembered in a dry run", async () => {
    const w = await both();
    expect((await w.run(true)).events).toBe(1);
    expect(await readdir(w.dir)).not.toContain("clerk.json");
    expect(await w.log(A)).toEqual([]);
    await w.run();
    w.gone.add("o/r#9");
    const before = await readFile(join(w.dir, "clerk.json"), "utf8");
    await w.run(true);
    expect(await readFile(join(w.dir, "clerk.json"), "utf8")).toBe(before);
    expect(await w.told(A)).toEqual(["o/r#2"]);
  });

  it("add no field to clerk.json", async () => {
    const w = await both();
    await w.run();
    expect(await w.keys()).toContain("held-waits:o/r#5");
    const known = Object.keys(emptyState());
    expect(Object.keys(JSON.parse(await readFile(join(w.dir, "clerk.json"), "utf8")) as object).filter((k) => !known.includes(k))).toEqual([]);
  });

  it("read each track once a run", async () => {
    const w = await both();
    await w.run();
    expect(w.reads).toEqual([A, B]);
  });

  it("escape a control character in a blocker's ref", async () => {
    const odd = ticketFromParts({ owner: "o", repo: "r\u001b[2J", number: 9 });
    // A whole run, with the odd blocker of a held ticket.
    const w = await world({ [A]: { tickets: { "o/r#5": held([odd]) } }, [B]: { tickets: { "o/r#2": newTicket(), "o/r#7": newTicket(["o/r#2"]) } } });
    await w.run();
    w.gone.add(formatTicketRef(odd));
    await w.run();
    expect(await w.log(A)).toEqual([unblocked("o/r#5", "o/r\\u001b[2J#9")]);
    expect(await w.told(B)).toEqual(["o/r#2"]);

    // The pass alone, with an odd ref as the `new` ticket itself: no track holds one in a whole run.
    const ticket = (ref: TicketRef, blockedBy: Ticket["blockedBy"]): Ticket => ({ ref, title: "", url: "", closed: false, status: "new", labels: [], blockedBy, blockersUnread: 0, askBeforeMerge: false });
    const track: Track = { ref: parseTicketRef(A), title: "", url: "", closed: false, labelled: true, ticketsTruncated: false, fetchedAt: "", tickets: [ticket(odd, []), ticket(parseTicketRef("o/r#7"), [{ ref: odd, closed: false }])] };
    const pass: BlockerPass = { tracks: [{ entry: { ref: track.ref, switches: DEFAULT_SWITCHES }, track }], everyTrack: true, clerkHolds: () => false, now: 1 };
    expect(blockerEvents({}, pass).get(A)?.map((e) => e.detail)).toEqual([unbriefed("o/r\\u001b[2J#9", "o/r#7", A)[2]]);
  });
});
