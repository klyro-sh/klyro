/** How the clerk ends the link of a finding that a ticket took in, over whole clerk runs. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import type { LinkedPull } from "../src/codehost/codehost.js";
import { createClerk, trackRegistry } from "../src/context.js";
import { EventBus } from "../src/events/bus.js";
import { FindingStore, findingsFile, type LoggedFinding } from "../src/findings.js";
import { appendBudget } from "../src/github/budget.js";
import { Clerk, type ClerkDeps, type ClerkReport, SETTLE_MS } from "../src/pipeline/clerk.js";
import { ClerkStateStore } from "../src/pipeline/state.js";
import { formatTicketRef, parseChangeRef, parseTicketRef, type TicketRef } from "../src/refs.js";
import { briefHash, parseBrief, RESULT_MARKER, withBrief } from "../src/tickets/brief.js";
import type { Ticket } from "../src/tickets/model.js";
import type { TicketStatus } from "../src/tickets/status.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const MINUTE = 60_000;
const WHAT = "SECRET-TEXT the retry comment is stale";
const FILE = "src/secret-path.ts";
const NOTE = "the findings that tickets took in could not be followed; tried again next run. `klyro finding list` says whether findings.json can be read";

afterEach(() => vi.restoreAllMocks());

/** Fails when a line of the report holds the finding's text or path. */
function quiet(report: ClerkReport): ClerkReport {
  expect(JSON.stringify(report)).not.toMatch(/SECRET-TEXT|secret-path/);
  return report;
}

function pull(state: LinkedPull["state"], author = "owner"): LinkedPull {
  return {
    ref: parseChangeRef("o/r#81"), url: "", state, draft: true, headSha: "abc", headRef: "klyro/2", author, baseRef: "main", defaultBranch: "main",
    closesCount: 1, checks: "pending", statuses: [], reviewDecision: "none", approvedAtHead: false,
  } as unknown as LinkedPull;
}

const TRACKERS = [
  { name: "GitHub", track: "o/r#1", ticket: "o/r#2", other: "o/r#3" },
  { name: "Linear", track: "linear:example:o/r:APP-1", ticket: "linear:example:o/r:APP-2", other: "linear:example:o/r:APP-3" },
];

describe.each(TRACKERS)("a finding in a $name ticket", ({ name, track, ticket: T, other }) => {
  /** The whole clerk over a board and pull requests in memory, with real events, state and findings. `T` is in review. */
  async function world() {
    const dir = await tempDir();
    const clock = new FakeClock();
    const registry = new TrackRegistry(join(dir, "tracks.json"));
    await registry.add(parseTicketRef(track), new Date(clock.now()));
    const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
    const store = new FindingStore({ stateDir: dir, clock });
    const board = new Map<string, { mark: TicketStatus; closed: boolean }>([[T, { mark: "review", closed: false }]]);
    const w = { pulls: [] as LinkedPull[], pullsError: undefined as Error | undefined, fresh: true, guard: 0, whileFollowing: async () => {} };
    const row = (key: string) => {
      const found = board.get(key);
      if (found === undefined) throw new Error(`no ticket ${key}`);
      return found;
    };
    // A closed ticket reads as done whatever its last status; only GitHub's label still shows that one.
    const ticket = (key: string): Ticket => {
      const { mark, closed } = row(key);
      return { ref: parseTicketRef(key), url: "", title: key, labels: name === "GitHub" ? [`klyro:${mark}`] : [], status: closed ? "done" : mark, closed, askBeforeMerge: false, blockedBy: [], blockersUnread: 0 };
    };
    const deps = (dryRun: boolean) =>
      ({
        tracks: {
          read: async () => ({
            track: { ref: parseTicketRef(track), url: "", title: "Track", closed: false, labelled: true, ticketsTruncated: false, fetchedAt: "", tickets: [...board.keys()].map(ticket) },
            fresh: w.fresh,
          }),
          setStatus: async (ref: TicketRef, status: TicketStatus) => {
            row(formatTicketRef(ref)).mark = status;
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
            await w.whileFollowing();
            if (w.pullsError !== undefined) throw w.pullsError;
            return w.pulls;
          },
          closeIssue: async (ref: TicketRef) => {
            row(formatTicketRef(ref)).closed = true;
          },
          merge: async () => {},
          body: async () => "",
        },
        state: new ClerkStateStore(join(dir, "clerk.json")),
        stateDir: dir,
        clock,
        dryRun,
        budgetGuardPercent: w.guard,
      }) as unknown as ClerkDeps;
    const run = async (dryRun = false) => {
      clock.advance(MINUTE);
      return quiet(await new Clerk(deps(dryRun)).run());
    };
    const take = async (key: string, ...ids: string[]) => store.take(parseTicketRef(key), ids, "m1", clock.now());
    const add = async (n: number) => (await store.add({ repo: "o/r", priority: "low", file: `${FILE}${n}`, what: WHAT, session: "w1" })).finding.id;
    const id = await add(1);
    const find = async (which = id): Promise<LoggedFinding> => {
      const found = await store.get(which);
      if (found === undefined) throw new Error(`no ${which}`);
      return found;
    };
    const isLinked = async () => {
      expect((await find()).taken?.ticket).toBe(T);
      expect(await find()).not.toHaveProperty("fixed");
    };
    const isFixed = async (which = id, key = T) => {
      expect((await find(which)).fixed).toMatchObject({ ticket: key, pr: "o/r#81" });
      expect(await find(which)).not.toHaveProperty("taken");
    };
    const isOpen = async () => {
      expect(await find()).not.toHaveProperty("taken");
      expect(await find()).not.toHaveProperty("fixed");
    };
    /** The clerk has seen the ticket open, with the finding linked. */
    const seen = async () => {
      await take(T, id);
      await run();
      await isLinked();
    };
    const close = (key = T) => void (row(key).closed = true);
    return { ...{ dir, clock, events, store, board, id, add, find, row, run, take, isLinked, isFixed, isOpen, seen, close }, w };
  }

  it("is fixed by a pull request merged by hand, and stays so after a second run", async () => {
    const k = await world();
    k.w.pulls = [pull("open")];
    await k.seen();
    k.w.pulls = [pull("merged")];
    k.close();
    expect((await k.run()).actions).toContain(`close finding ${k.id} (o/r#81 merged for ${T})`);
    await k.isFixed();
    const before = await readFile(findingsFile(k.dir), "utf8");
    expect((await k.run()).actions).toEqual([]);
    expect(await readFile(findingsFile(k.dir), "utf8")).toBe(before);
  });

  it("is fixed in each of the two tickets one pull request closed", async () => {
    const k = await world();
    k.board.set(other, { mark: "review", closed: false });
    const second = await k.add(2);
    await k.take(other, second);
    await k.seen();
    k.w.pulls = [pull("merged")];
    k.close();
    k.close(other);
    await k.run();
    await k.isFixed();
    await k.isFixed(second, other);
  });

  it.each(["", ", and the merging run cannot read the event log"])("is fixed in the second ticket one pull request closed, also when only a later run can settle it%s", async (unreadable) => {
    const k = await world();
    k.board.set(other, { mark: "review", closed: false });
    const second = await k.add(2);
    await k.take(other, second);
    await k.seen();
    k.w.pulls = [pull("merged")];
    k.close();
    k.close(other);
    const file = findingsFile(k.dir);
    const good = await readFile(file, "utf8");
    await writeFile(file, "{");
    const read = vi.spyOn(EventBus.prototype, "read");
    if (unreadable !== "") read.mockRejectedValue(new Error("EIO"));
    expect((await k.run()).notes).toContain(NOTE);
    read.mockRestore();
    await writeFile(file, good);
    await k.run();
    await k.isFixed();
    await k.isFixed(second, other);
    await k.run();
    expect((await k.events.read(parseTicketRef(track))).filter((e) => e.type === "merged").map((e) => e.ticket)).toEqual([T, other]);
  });

  it("is open again when its ticket was closed by hand while ready", async () => {
    const k = await world();
    k.row(T).mark = "ready";
    await k.seen();
    k.close();
    expect((await k.run()).actions).toContain(`open finding ${k.id} again (${T} closed without a merge)`);
    await k.isOpen();
  });

  it("is open again when its ticket was closed in review with its pull request closed", async () => {
    const k = await world();
    k.w.pulls = [pull("open")];
    await k.seen();
    k.w.pulls = [pull("closed")];
    await k.run();
    await k.isLinked();
    k.close();
    await k.run();
    await k.isOpen();
  });

  it("is open again after klyro ticket close", async () => {
    const k = await world();
    k.row(T).mark = "ready";
    await k.seen();
    k.row(T).mark = "done";
    k.close();
    await k.run();
    await k.isOpen();
  });

  it("is not fixed by another account's merged pull request that says it closes the ticket", async () => {
    const k = await world();
    await k.seen();
    k.w.pulls = [pull("merged", "stranger")];
    k.close();
    await k.run();
    await k.isOpen();
  });

  it("stays linked while its pull requests cannot be read, and is fixed once they can", async () => {
    const k = await world();
    k.w.pulls = [pull("open")];
    await k.seen();
    k.w.pulls = [pull("merged")];
    k.close();
    k.w.pullsError = new Error("HTTP 502");
    await k.run();
    await k.isLinked();
    k.w.pullsError = undefined;
    await k.run();
    await k.isFixed();
  });

  it("stays linked while the budget guard skips its ticket, and is fixed after", async () => {
    const k = await world();
    await k.seen();
    k.w.pulls = [pull("merged")];
    k.close();
    k.w.guard = 20;
    const now = k.clock.now();
    appendBudget(k.dir, { src: "client", cmd: "klyro", resource: "graphql", used: 4900, remaining: 100, limit: 5000, reset: Math.floor(now / 1000) + 1800 }, now);
    expect((await k.run()).notes.join("\n")).toContain("budget is below 20%");
    await k.isLinked();
    k.w.guard = 0;
    await k.run();
    await k.isFixed();
  });

  it("stays linked while the merge's event cannot be written on two runs, and is fixed once it is", async () => {
    const k = await world();
    await k.run();
    k.w.pulls = [pull("merged")];
    k.close();
    // Linked after this run read the track, so only the event can tell a later one of the merge.
    k.w.whileFollowing = async () => {
      k.w.whileFollowing = async () => {};
      await k.take(T, k.id);
    };
    const append = vi.spyOn(EventBus.prototype, "append").mockRejectedValue(new Error("disk full"));
    await k.run();
    await k.isLinked();
    await k.run();
    await k.isLinked();
    append.mockRestore();
    await k.run();
    await k.isFixed();
  });

  it("stays linked while the closed ticket has an open pull request, which merges later", async () => {
    const k = await world();
    k.w.pulls = [pull("open")];
    await k.seen();
    k.close();
    await k.run();
    await k.run();
    await k.isLinked();
    k.w.pulls = [pull("merged")];
    await k.run();
    await k.isFixed();
  });

  it("stays linked with the track read from a cache, and with the ticket gone from the track", async () => {
    const k = await world();
    await k.seen();
    k.close();
    k.w.fresh = false;
    await k.run();
    await k.isLinked();
    k.w.fresh = true;
    k.board.delete(T);
    await k.run();
    await k.isLinked();
  });

  it("stays linked in a closed ticket whose merge is older than the link, with another pull request open", async () => {
    const k = await world();
    await k.events.append(parseTicketRef(track), [{ type: "merged", ticket: T, pr: "o/r#80", detail: "merged" }]);
    k.clock.advance(1);
    k.w.pulls = [pull("open")];
    await k.seen();
    k.close();
    expect((await k.run()).notes).not.toContain(NOTE);
    await k.isLinked();
  });

  it("stays linked in an open ticket, without a read of the event log", async () => {
    const k = await world();
    await k.seen();
    const read = vi.spyOn(EventBus.prototype, "read").mockRejectedValue(new Error("EIO"));
    const { notes } = await k.run();
    const reads = read.mock.calls.length;
    read.mockRestore();
    expect(notes).not.toContain(NOTE);
    expect(reads).toBe(0);
    await k.isLinked();
  });

  it("leaves a link alone that was released, or made anew, while the clerk ran", async () => {
    const k = await world();
    await k.seen();
    k.w.pulls = [pull("merged")];
    k.close();
    k.w.whileFollowing = () => k.store.release(k.id);
    expect((await k.run()).actions.join("\n")).not.toContain(k.id);
    await k.isOpen();

    const again = await world();
    await again.seen();
    again.w.pulls = [pull("merged")];
    again.close();
    again.w.whileFollowing = async () => {
      again.w.whileFollowing = async () => {};
      await again.store.release(again.id);
      again.clock.advance(1);
      await again.take(T, again.id);
    };
    expect((await again.run()).actions.join("\n")).not.toContain(again.id);
    await again.isLinked();
    await again.run();
    await again.isFixed();
  });

  it("says once, without its text, that findings.json cannot be read, and does the rest of the run", async () => {
    const reports = [];
    for (const broken of [false, true]) {
      const k = await world();
      await k.run();
      k.w.pulls = [pull("merged")];
      k.close();
      if (broken) await writeFile(findingsFile(k.dir), `{"version":1,"findings":[{"what":"${WHAT}" ${FILE}`);
      const { actions, notes, events } = await k.run();
      reports.push({ actions, notes, events, log: (await k.events.read(parseTicketRef(track))).map((e) => e.type) });
    }
    const [whole, broken] = reports;
    expect(whole?.log).toContain("merged");
    expect(broken).toEqual({ ...whole, notes: [...(whole?.notes ?? []), NOTE] });
  });

  it("writes nothing in a dry run, and names what it would do", async () => {
    const k = await world();
    k.board.set(other, { mark: "ready", closed: false });
    const second = await k.add(2);
    await k.take(other, second);
    await k.seen();
    k.w.pulls = [pull("merged")];
    k.close();
    const before = await readFile(findingsFile(k.dir), "utf8");
    expect((await k.run(true)).actions).toContain(`would close finding ${k.id} (o/r#81 merged for ${T})`);
    k.w.pulls = [];
    k.close(other);
    expect((await k.run(true)).actions).toContain(`would open finding ${second} again (${other} closed without a merge)`);
    expect(await readFile(findingsFile(k.dir), "utf8")).toBe(before);
  });
});

describe("with the clerk createClerk builds, on GitHub", () => {
  const T = "o/r#2";

  async function world(options: { body?: string; config?: object } = {}) {
    const gh = new FakeGitHub();
    gh.repoLabels.set("o/r", new Set(["new", "ready", "working", "review", "held", "done", "track"].map((l) => `klyro:${l}`)));
    gh.addIssue("o/r#1", { labels: ["klyro:track"], subIssues: [T] });
    gh.addIssue(T, { labels: ["klyro:review"], body: options.body ?? "" });
    const paths = await tempPaths();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(paths.configFile, JSON.stringify(options.config ?? {}));
    const clock = new FakeClock();
    const registry = trackRegistry(paths);
    await registry.add(parseTicketRef("o/r#1"), new Date(clock.now()));
    await registry.setSwitch(parseTicketRef("o/r#1"), "autoMerge", "true");
    const run = fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run;
    const deps = { env: { GITHUB_TOKEN: "t", KLYRO_ROLE: "manager", KLYRO_SESSION: "m1" }, paths, run, github: { fetch: gh.fetch, throttle: false }, clock };
    const store = new FindingStore({ stateDir: paths.stateDir, clock });
    const { id } = (await store.add({ repo: "o/r", priority: "low", file: FILE, what: WHAT, session: "w1" })).finding;
    await buildProgram({ ...deps, out: () => {}, fail: () => {}, interactive: async () => 0 }).parseAsync(["node", "klyro", "finding", "take", T, id]);
    const clerk = async (dryRun = false) => quiet(await (await createClerk(deps, { dryRun })).run());
    return { gh, clock, store, id, clerk };
  }

  it("is fixed when the clerk merges the pull request, which a dry run names before", async () => {
    const w = await world();
    w.gh.addPull("o/r#81", { closes: [T] });
    await w.clerk();
    w.clock.advance(SETTLE_MS);
    expect((await w.clerk(true)).actions).toContain(`would close finding ${w.id} (o/r#81 merged for ${T})`);
    expect((await w.store.get(w.id))?.taken?.ticket).toBe(T);
    expect((await w.clerk()).actions).toContain(`close finding ${w.id} (o/r#81 merged for ${T})`);
    expect(w.gh.merges).toHaveLength(1);
    w.clock.advance(MINUTE);
    await w.clerk();
    expect((await w.store.get(w.id))?.fixed).toMatchObject({ ticket: T, pr: "o/r#81" });
  });

  it("is open again when a ships: none result was accepted", async () => {
    const brief = {
      ...parseBrief("## Goal\n\nG\n\n## Acceptance\n\n- `klyro x` prints y\n\n## Security\n\nNone: the change only rewords a help line.\n\n## Out of scope\n\nNone.\n\n## Accepted edge cases\n\nNone.", "write"),
      ships: "none" as const,
    };
    const w = await world({ body: withBrief("", brief, briefHash(brief, parseTicketRef(T))), config: { gates: { acceptResults: "auto" } } });
    w.gh.addComment(T, `${RESULT_MARKER}\nDone.\n\n## Acceptance\n- PASS 1: ${brief.acceptance[0]}\n`);
    await w.clerk();
    expect(w.gh.issue(T)).toMatchObject({ state: "CLOSED", labels: ["klyro:done"] });
    w.clock.advance(MINUTE);
    await w.clerk();
    const finding = await w.store.get(w.id);
    expect(finding).toBeDefined();
    expect(finding).not.toHaveProperty("taken");
    expect(finding).not.toHaveProperty("fixed");
  });
});
