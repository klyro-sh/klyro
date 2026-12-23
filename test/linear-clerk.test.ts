/** What the clerk does for a Linear ticket that it does not do for a GitHub one: a closed one shows no last status, and a pull request can be refused. */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ChangeRefusal, ChangeRefusedError, type LinkedPull } from "../src/codehost/codehost.js";
import { EventBus } from "../src/events/bus.js";
import { Clerk, type ClerkDeps } from "../src/pipeline/clerk.js";
import { ClerkStateStore } from "../src/pipeline/state.js";
import { parseChangeRef, parseTicketRef, formatTicketRef } from "../src/refs.js";
import type { Ticket } from "../src/tickets/model.js";
import type { TicketStatus } from "../src/tickets/status.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { FakeClock, tempDir } from "./helpers.js";

const TRACK = "linear:example:owner/app:APP-1";
const TICKET = "linear:example:owner/app:APP-42";

function pullOf(state: LinkedPull["state"], number = 81): LinkedPull {
  return {
    ref: parseChangeRef(`owner/app#${number}`), url: `https://github.com/owner/app/pull/${number}`, state, draft: true, headSha: "abc", headRef: "klyro/APP-42",
    author: "owner", baseRef: "main", defaultBranch: "main", closesCount: 1, checks: "pending", statuses: [], reviewDecision: "none", approvedAtHead: false,
  } as unknown as LinkedPull;
}

async function world() {
  const dir = await tempDir();
  const clock = new FakeClock();
  const registry = new TrackRegistry(join(dir, "tracks.json"));
  await registry.add(parseTicketRef(TRACK), new Date(clock.now()));
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const board = new Map<string, TicketStatus>();
  const world = { pulls: [] as LinkedPull[], error: undefined as Error | undefined, reads: 0, done: [] as string[] };
  const ticket = (key: string, status: TicketStatus): Ticket => ({
    ref: parseTicketRef(key), url: "", title: key, labels: [], status, closed: status === "done", askBeforeMerge: false, blockedBy: [], blockersUnread: 0,
  });
  const deps = {
    tracks: {
      read: async () => ({
        track: { ref: parseTicketRef(TRACK), url: "", title: "Track", closed: false, labelled: true, ticketsTruncated: false, fetchedAt: "", tickets: [...board].map(([key, status]) => ticket(key, status)) },
        fresh: true,
      }),
      setStatus: async (ref: Ticket["ref"], status: TicketStatus) => {
        if (status === "done") world.done.push(formatTicketRef(ref));
        board.set(formatTicketRef(ref), status);
      },
      readBrief: async () => ({ body: "", closed: false }),
      readResult: async () => undefined,
    },
    registry,
    sessions: { list: async () => [] },
    events,
    pulls: {
      viewer: async () => "owner",
      linked: async () => {
        world.reads += 1;
        if (world.error !== undefined) throw world.error;
        return world.pulls;
      },
      closeIssue: async () => {},
      merge: async () => {},
      body: async () => "",
    },
    state: new ClerkStateStore(join(dir, "clerk.json")),
    stateDir: dir,
    clock,
    budgetGuardPercent: 0,
  } as unknown as ClerkDeps;
  /** The clerk dies after it wrote its events and before it saved its state. */
  const crash = async () => {
    const append = events.append.bind(events);
    const write = deps.state.write.bind(deps.state);
    events.append = async (...args) => { const sent = await append(...args); deps.state.write = async () => { throw new Error("killed"); }; return sent; };
    await expect(new Clerk(deps).run()).rejects.toThrow("killed");
    events.append = append;
    deps.state.write = write;
  };
  const log = async () => (await events.read(parseTicketRef(TRACK))).filter((e) => e.type === "merged" || e.type === "merge-blocked");
  return { ...{ board, log, dir, crash }, world, run: () => new Clerk(deps).run(), state: () => deps.state.read() };
}

describe("a Linear ticket merged by hand", () => {
  it("gets one merged event and the finish work, though Linear shows it done before the clerk looks, and is then read no more", async () => {
    const w = await world();
    w.board.set(TICKET, "review");
    w.world.pulls = [pullOf("open")];
    await w.run();
    expect(await w.log()).toEqual([]);

    w.board.set(TICKET, "done");
    w.world.pulls = [pullOf("merged")];
    await w.run();
    expect((await w.log()).map((e) => [e.type, e.ticket, e.pr])).toEqual([["merged", TICKET, "owner/app#81"]]);
    expect(w.world.done).toEqual([TICKET]);

    const { reads } = w.world;
    await w.run();
    await w.run();
    expect(await w.log()).toHaveLength(1);
    expect(w.world.reads).toBe(reads);
  });

  it("gets its event once when the clerk dies before it saves its state", async () => {
    const w = await world();
    w.board.set(TICKET, "review");
    w.world.pulls = [pullOf("open")];
    await w.run();
    w.world.pulls = [pullOf("merged")];
    await w.crash();
    expect(await w.log()).toHaveLength(1);
    await w.run();
    await w.run();
    expect(await w.log()).toHaveLength(1);
    expect((await w.state()).tickets[TICKET.toLowerCase()]).toMatchObject({ status: "done", closed: true });
  });

  it("gets its own event when one pull request closed two tickets", async () => {
    const w = await world();
    const other = "linear:example:owner/app:APP-43";
    for (const key of [TICKET, other]) w.board.set(key, "review");
    await w.run();
    for (const key of [TICKET, other]) w.board.set(key, "done");
    w.world.pulls = [pullOf("merged")];
    await w.run();
    await w.run();
    expect((await w.log()).map((e) => [e.type, e.ticket])).toEqual([["merged", TICKET], ["merged", other]]);
  });

  it("counts from any open status the clerk last read", async () => {
    for (const status of ["ready", "working", "held"] as const) {
      const w = await world();
      w.board.set(TICKET, status);
      await w.run();
      w.board.set(TICKET, "done");
      w.world.pulls = [pullOf("merged")];
      await w.run();
      await w.run();
      expect((await w.log()).map((e) => e.type), status).toEqual(["merged"]);
    }
  });

  it("is tried again when its pull requests could not be read, and waits while one is still open", async () => {
    const w = await world();
    w.board.set(TICKET, "review");
    w.world.pulls = [pullOf("open")];
    await w.run();
    w.board.set(TICKET, "done");
    w.world.error = new Error("Linear HTTP 502");
    expect((await w.run()).notes.join("\n")).toContain("Linear HTTP 502");
    w.world.error = undefined;
    await w.run();
    expect(await w.log()).toEqual([]);
    w.world.pulls = [pullOf("merged")];
    await w.run();
    expect(await w.log()).toHaveLength(1);
  });

  it("gets no event and no read when it was done before the clerk first saw it", async () => {
    const w = await world();
    w.board.set(TICKET, "done");
    w.world.pulls = [pullOf("merged")];
    await w.run();
    await w.run();
    expect(await w.log()).toEqual([]);
    expect(w.world.reads).toBe(0);
  });

  it("is read once and let go when it was closed with no pull request", async () => {
    const w = await world();
    w.board.set(TICKET, "review");
    await w.run();
    const before = w.world.reads;
    w.board.set(TICKET, "done");
    await w.run();
    await w.run();
    expect(w.world.reads).toBe(before + 1);
    expect(await w.log()).toEqual([]);
  });
});

it("reads a Linear ticket it finished itself no more", async () => {
  const w = await world();
  w.board.set(TICKET, "review");
  w.world.pulls = [pullOf("merged")];
  await w.run();
  expect(await w.log()).toHaveLength(1);
  const { reads } = w.world;
  await w.run();
  expect(w.world.reads).toBe(reads);
  expect((await w.state()).tickets[TICKET.toLowerCase()]).toMatchObject({ status: "done", closed: true });
});

it("tells the manager why a pull request is refused, once per reason, and again when it comes back", async () => {
  const w = await world();
  const refused = (code: ChangeRefusal, reason: string) => new ChangeRefusedError(parseChangeRef("owner/app#81"), "abc", code, reason);
  w.board.set(TICKET, "review");
  w.world.error = refused("other-ticket", "closes APP-42 and also APP-43");
  expect((await w.run()).notes.join("\n")).toContain("also APP-43");
  await w.run();
  w.world.error = refused("other-ticket", "closes APP-42 and also APP-43, in other words");
  await w.run();
  expect((await w.log()).map((e) => [e.type, e.ticket, e.pr, e.detail])).toEqual([["merge-blocked", TICKET, "owner/app#81", "owner/app#81 closes APP-42 and also APP-43"]]);
  w.world.error = refused("github-issue", "closes APP-42 and also a GitHub issue");
  await w.run();
  expect(await w.log()).toHaveLength(2);
  w.world.error = undefined;
  w.world.pulls = [pullOf("open")];
  await w.run();
  w.world.error = refused("github-issue", "closes APP-42 and also a GitHub issue");
  await w.run();
  expect(await w.log()).toHaveLength(3);
});
