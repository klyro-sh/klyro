import { readFile, writeFile } from "node:fs/promises";
import { GITHUB_BUDGET_CHECK } from "../src/github/budget.js";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { gatesReader, parseConfig } from "../src/config.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { failedQuestionText } from "../src/pipeline/clerk.js";
import { findingStuckText } from "../src/pipeline/held-findings.js";
import type { ClerkState, MergeHolds, StallEntry } from "../src/pipeline/state.js";
import { liveWaits, type RunnerWait } from "../src/pipeline/waits.js";
import type { SessionView } from "../src/sessions/service.js";
import { liveWorkers, workerSlots } from "../src/sessions/slots.js";
import { SettingsService } from "../src/settings.js";
import type { Ticket, Track } from "../src/tickets/model.js";
import { formatChangeRef, parseChangeRef, parseTicketRef, type ChangeRef } from "../src/refs.js";
import type { ReviewDetail, ReviewFinding } from "../src/github/review-panel.js";
import type { TicketStatus } from "../src/tickets/status.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { trackKey, type TrackView } from "../src/tracks/service.js";
import { trackToJson } from "../src/github/ref-json.js";
import type { ReadCache } from "../src/tracker/tracker.js";
import { buildOpenApi } from "../src/web/api.js";
import { nowSchema, sessionsSchema, shippedSchema, waitingSchema } from "../src/web/schemas.js";
import { COUNT_RETRY_MS, COUNT_TTL_MS, HEALTH_TTL_MS, type RaisedItem, ReviewCache, TRACK_TTL_MS, WebViews, decisionLink, decisionRelated, findingLink, findingRelated, safeHref, withDecisionRelated, withDecisionSettings } from "../src/web/views.js";
import { movedPage } from "../src/web/pages.js";
import { activityText, changeCommand, type NeedItem, type NeedParts, type TicketCard } from "../src/web/shared.js";
import { shellQuote } from "../src/text.js";
import type { HealthCheck } from "../src/web/shared-admin.js";
import { uniqueIds } from "../src/web/needs.js";
import type { Decision } from "../src/decisions/model.js";
import { sampleDecision, sampleTrustDecision } from "./decision-fixtures.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";

/** A laid-out item's `text`: its header, then its reason, joined by spaces. */
const joined = (p: NeedParts): string => [p.before + p.ref + p.after, ...p.reason].join(" ");

function ticket(n: number, status: TicketStatus, extra: Partial<Ticket> = {}): Ticket {
  return {
    ref: parseTicketRef(`o/r#${n}`),
    title: `Ticket ${n}`,
    url: `https://github.com/o/r/issues/${n}`,
    closed: status === "done",
    status,
    labels: [`klyro:${status}`],
    blockedBy: [],
    blockersUnread: 0,
    askBeforeMerge: false,
    ...extra,
  };
}

function trackView(tickets: Ticket[], fresh = true): TrackView {
  const track: Track = {
    ref: parseTicketRef("o/r#1"),
    title: "Cache work",
    url: "https://github.com/o/r/issues/1",
    closed: false,
    labelled: true,
    tickets,
    ticketsTruncated: false,
    fetchedAt: new Date(0).toISOString(),
  };
  return { track, fresh };
}

function session(name: string, role: "manager" | "worker" | "triage", ref: string, state: SessionView["state"], track?: string): SessionView {
  return {
    record: { name, role, ref, cwd: "/tmp", startedAt: new Date(0).toISOString(), ...(track !== undefined ? { track } : {}) } as SessionView["record"],
    state,
  };
}

async function world(
  options: {
    titles?: Readonly<Record<string, string>>;
    reviewDetail?: (pr: ChangeRef) => Promise<ReviewDetail>;
    config?: Record<string, unknown>;
    /** In place of the cache `titles` makes. */
    cache?: Pick<ReadCache, "peek">;
  } = {},
) {
  const dir = await tempDir();
  const clock = new FakeClock(Date.parse("2026-12-10T12:00:00Z"));
  const registry = new TrackRegistry(join(dir, "tracks.json"), clock, gatesReader(join(dir, "config.json")));
  if (options.config !== undefined) await writeFile(join(dir, "config.json"), JSON.stringify(options.config));
  await registry.add(parseTicketRef("o/r#1"), new Date(0));
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const store = new DecisionStore({ dir: join(dir, "decisions"), clock });
  const settings = new SettingsService({ configFile: join(dir, "config.json"), registry, logFile: join(dir, "settings.log"), clock });
  /** The kept read of a track, by its cache key. */
  const titleOf = (key: string) => Object.entries(options.titles ?? {}).flatMap(([ref, title]) => (key === trackKey(parseTicketRef(ref)) ? [{ title }] : []))[0];
  let reads = 0;
  let doctorRuns = 0;
  let escalated: RaisedItem[] = [];
  let stalled: () => readonly StallEntry[] = () => [];
  let tickets: ClerkState["tickets"] = {};
  let stallCheck = false;
  /** runner-waits.json and clerk.json's watchdog entries, joined as context.ts joins them. */
  let waits: () => readonly RunnerWait[] = () => [];
  let watchdog: readonly StallEntry[] = [];
  let extraChecks: HealthCheck[] = [];
  let holds: () => MergeHolds = () => new Map();
  let pulls: () => ReadonlyMap<string, string> = () => new Map();
  let runs: () => ReadonlyMap<string, string> = () => new Map();
  let eventsFail = false;
  let configFails = false;
  let sessionsFail = false;
  let settled: (d: Decision) => boolean = () => false;
  let doctorFails = false;
  let next: () => TrackView | Promise<TrackView> = () =>
    trackView([ticket(2, "ready", { blockedBy: [{ ref: parseTicketRef("o/r#3"), closed: false }] }), ticket(4, "held"), ticket(5, "review", { statusProblem: "two status labels" }), ticket(6, "done")]);
  let sessions: SessionView[] = [session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), session("klyro-worker-o-r-7", "worker", "o/r#7", "needs-trust")];
  const views = new WebViews({
    registry,
    tracks: async () => ({
      read: async () => {
        reads += 1;
        return next();
      },
    }),
    sessions: async () => ({
      list: async () => {
        if (sessionsFail) throw new Error("tmux could not be read");
        return sessions;
      },
    }),
    store,
    settled: async (d) => settled(d),
    ...(options.titles !== undefined ? { cache: { peek: async <T>(key: string) => titleOf(key) as T | undefined } } : {}),
    ...(options.cache !== undefined ? { cache: options.cache } : {}),
    events: {
      read: async (track, after) => {
        if (eventsFail) throw new Error("events could not be read");
        return events.read(track, after);
      },
      cursor: (track) => events.cursor(track),
    },
    doctor: async () => {
      doctorRuns += 1;
      if (doctorFails) throw new Error("the checks could not start");
      return [
        { name: "config", status: "ok", detail: "valid" },
        { name: "jobs", status: "warn", detail: "clerk not scheduled; run `klyro install`" },
        ...(stallCheck ? [{ name: "stalls", status: "warn" as const, detail: "1 stalled session(s): screen text" }] : []),
        ...extraChecks,
      ];
    },
    config: async () => {
      if (configFails) throw new Error("config.json could not be read");
      return parseConfig({ timeZone: "Europe/Sofia", ...options.config });
    },
    settings,
    clock,
    escalations: async () => escalated,
    tickets: async () => tickets,
    stalls: async () => stalled(),
    waits: async () => liveWaits(waits(), watchdog),
    mergeHolds: async () => holds(),
    openPulls: async () => pulls(),
    ciRuns: async () => runs(),
    ...(options.reviewDetail !== undefined ? { reviewDetail: options.reviewDetail } : {}),
  });
  return {
    setSettled: (value: boolean) => (settled = () => value),
    setSettledBy: (fn: (d: Decision) => boolean) => (settled = fn),
    failDoctor: (on = true) => (doctorFails = on),
    setEscalations: (e: RaisedItem[]) => (escalated = e),
    setTickets: (t: ClerkState["tickets"]) => (tickets = t),
    setStalls: (fn: () => readonly StallEntry[]) => (stalled = fn),
    setStallCheck: (on: boolean) => (stallCheck = on),
    setWaits: (fn: () => readonly RunnerWait[]) => (waits = fn),
    setWatchdog: (entries: readonly StallEntry[]) => (watchdog = entries),
    setExtraChecks: (checks: HealthCheck[]) => (extraChecks = checks),
    setMergeHolds: (entries: ReadonlyArray<readonly [string, NonNullable<ReturnType<MergeHolds["get"]>>]>) => (holds = () => new Map(entries)),
    failMergeHolds: (reason: unknown = new Error("clerk.json could not be read")) =>
      (holds = () => {
        throw reason;
      }),
    setOpenPulls: (entries: ReadonlyArray<readonly [string, string]>) => (pulls = () => new Map(entries)),
    failOpenPulls: () =>
      (pulls = () => {
        throw new Error("clerk.json could not be read");
      }),
    setCiRuns: (entries: ReadonlyArray<readonly [string, string]>) => (runs = () => new Map(entries)),
    failCiRuns: () =>
      (runs = () => {
        throw new Error("ci-runs.json could not be read");
      }),
    failEvents: () => (eventsFail = true),
    failConfig: () => (configFails = true),
    failSessions: () => (sessionsFail = true),
    views,
    clock,
    events,
    store,
    registry,
    reads: () => reads,
    doctorRuns: () => doctorRuns,
    setNext: (fn: () => TrackView | Promise<TrackView>) => (next = fn),
    setSessions: (s: SessionView[]) => (sessions = s),
  };
}

describe("Now view", () => {
  it("shows a stall watchdog item as its own text, with Peek and Open terminal only", async () => {
    const w = await world();
    const since = w.clock.now() - 20 * 60_000;
    const manager: SessionView = { ...session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), activity: { state: "idle", since } };
    w.setSessions([manager]);
    const text = "klyro-manager-o-r-1 has had a line typed in its prompt and not sent for 15 min; open its terminal and send or clear it";
    w.setEscalations([{ kind: "stall", track: "o/r#1", session: "klyro-manager-o-r-1", state: "idle", since, at: w.clock.now(), text }]);
    const items = (await w.views.now()).needsYou.filter((n) => n.kind === "session");
    expect(items.map((n) => n.text)).toEqual([text]);
    expect(items[0]?.actions?.map((a) => a.id)).toEqual(["peek", "open-terminal"]);
    // Gone once the manager moved on.
    w.setSessions([{ ...manager, activity: { state: "working", since: w.clock.now() } }]);
    expect((await w.views.now()).needsYou.filter((n) => n.kind === "session")).toEqual([]);
  });

  it("shows one short line per stalled session, with Peek and Open terminal and no link, in place of the stalls check", async () => {
    const w = await world();
    w.setStallCheck(true);
    const since = w.clock.now() - 20 * 60_000;
    const entry: StallEntry = { cause: "unclassified", ownerOnly: false, track: "o/r#1", session: "klyro-manager-o-r-1", role: "manager", since, fixes: 0, health: { at: since } };
    w.setStalls(() => [entry, { ...entry, session: "klyro-manager-gone" }]);
    const needsYou = (await w.views.now()).needsYou;
    expect(needsYou.filter((n) => n.kind === "health" && n.text.startsWith("stalls"))).toEqual([]);
    const items = needsYou.filter((n) => n.text.includes("stalled 20 min"));
    expect(items).toEqual([
      {
        kind: "session",
        text: "klyro-manager-o-r-1: manager on o/r#1, stalled 20 min, no known cause",
        id: "session:klyro-manager-o-r-1",
        label: "Stalled manager",
        title: "Get the manager of o/r#1 going again?",
        track: "o/r#1",
        since: new Date(since).toISOString(),
        actions: [
          { id: "peek", label: "Peek", session: "klyro-manager-o-r-1", role: "manager" },
          { id: "open-terminal", label: "Open terminal", session: "klyro-manager-o-r-1", role: "manager" },
        ],
        related: [
          { kind: "manager-session", label: "klyro-manager-o-r-1", href: "/sessions?session=klyro-manager-o-r-1" },
          { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
        ],
      },
    ]);
  });

  it("still answers, with no stall item, when the stalled sessions cannot be read, and keeps the stalls check's item", async () => {
    const w = await world();
    w.setStallCheck(true);
    w.setStalls(() => {
      throw new Error("clerk.json could not be read");
    });
    const needsYou = (await w.views.now()).needsYou;
    expect(needsYou.filter((n) => n.kind === "session" && n.text.includes("stalled"))).toEqual([]);
    expect(needsYou.filter((n) => n.kind === "health" && n.text.startsWith("stalls: "))).toHaveLength(1);
  });

  describe("a ready ticket waiting on a stalled worker", () => {
    const worker = "klyro-worker-o-r-2";
    const LIMIT = `${worker} stopped at the Claude Code usage limit`;
    async function waiting(options: { stalls?: boolean } = {}) {
      const w = await world();
      const since = w.clock.now() - 40 * 60_000;
      const wait = (n: number): RunnerWait => ({ track: "o/r#1", ticket: `o/r#${n}`, other: "o/r#2", pull: "o/r#9", session: worker, cause: "usage-limit", since });
      const entry: StallEntry = { cause: "usage-limit", ownerOnly: false, track: "o/r#1", session: worker, role: "worker", ticket: "o/r#2", since, fixes: 0 };
      w.setWaits(() => [wait(5), wait(8)]);
      w.setWatchdog([entry]);
      w.setSessions([session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), { ...session(worker, "worker", "o/r#2", "running"), activity: { state: "idle", since } }]);
      if (options.stalls !== false) w.setEscalations([{ kind: "stall", track: "o/r#1", session: worker, ticket: "o/r#2", state: "idle", since, at: w.clock.now(), text: LIMIT }]);
      return { w, entry };
    }

    it("is no item of its own; the stalled worker's item names the tickets that wait on it", async () => {
      const { w } = await waiting();
      const needsYou = (await w.views.now()).needsYou;
      expect(needsYou.filter((n) => n.text.includes(" waits on "))).toEqual([]);
      const stall = needsYou.filter((n) => n.kind === "session" && n.text.startsWith(LIMIT));
      expect(stall.map((n) => n.text)).toEqual([`${LIMIT}; 2 ready tickets wait on it: o/r#5, o/r#8`]);
      nowSchema.parse(await w.views.now());
    });

    it("shows nothing for the waits while the stall raises no item, as while Klyro heals it", async () => {
      const { w } = await waiting({ stalls: false });
      const needsYou = (await w.views.now()).needsYou;
      expect(needsYou.filter((n) => n.text.includes(" waits on ") || n.text.includes(worker))).toEqual([]);
    });

    it("names at most five waiting tickets and counts the rest", async () => {
      const { w, entry } = await waiting();
      const waits = (count: number): RunnerWait[] =>
        Array.from({ length: count }, (_, i) => ({ track: "o/r#1", ticket: `o/r#${i + 11}`, other: "o/r#2", session: worker, cause: "usage-limit", since: entry.since }));
      const text = async () => (await w.views.now()).needsYou.find((n) => n.kind === "session" && n.text.startsWith(LIMIT))?.text;
      const five = "o/r#11, o/r#12, o/r#13, o/r#14, o/r#15";
      w.setWaits(() => waits(5));
      expect(await text()).toMatch(new RegExp(`; 5 ready tickets wait on it: ${five}$`));
      w.setWaits(() => waits(7));
      expect(await text()).toMatch(new RegExp(`; 7 ready tickets wait on it: ${five}; and 2 more$`));
    });

    it("names the waiting tickets on an escalated stall item too, as for a menu the owner must answer", async () => {
      const { w, entry } = await waiting({ stalls: false });
      w.setWatchdog([{ ...entry, cause: "menu", ownerOnly: true }]);
      w.setWaits(() => [{ track: "o/r#1", ticket: "o/r#5", other: "o/r#2", session: worker, cause: "menu", since: entry.since }]);
      const since = w.clock.now() - 30 * 60_000;
      w.setSessions([{ ...session(worker, "worker", "o/r#2", "running"), activity: { state: "waiting-permission", since } }]);
      const text = `${worker} has shown a menu for 20 min; open its terminal and pick an option`;
      w.setEscalations([{ kind: "stall", track: "o/r#1", session: worker, ticket: "o/r#2", state: "waiting-permission", since, at: w.clock.now(), text }]);
      const items = (await w.views.now()).needsYou.filter((n) => n.kind === "session");
      expect(items.map((n) => n.text)).toEqual([`${text}; 1 ready ticket waits on it: o/r#5`]);
    });

    it("names no ticket once the stall it waited on has ended or started over under the same session", async () => {
      const { w, entry } = await waiting();
      const line = LIMIT;
      for (const changed of [{ ...entry, since: entry.since + 1 }, { ...entry, cause: "api-error" as const }]) {
        w.setWatchdog([changed]);
        const stall = (await w.views.now()).needsYou.filter((n) => n.kind === "session" && n.text.startsWith(LIMIT));
        expect(stall.map((n) => n.text)).toEqual([line]);
      }
    });

    it("keeps the stall item unchanged when the waits cannot be read", async () => {
      const { w } = await waiting();
      w.setWaits(() => {
        throw new Error("runner-waits.json could not be read");
      });
      const stall = (await w.views.now()).needsYou.filter((n) => n.kind === "session" && n.text.startsWith(LIMIT));
      expect(stall.map((n) => n.text)).toEqual([LIMIT]);
    });
  });

  it("drops a held ticket once its merge question is settled, not merely answered", async () => {
    const w = await world();
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    const held = async () => (await w.views.now()).needsYou.filter((n) => n.kind === "held").length;
    await w.store.post(sampleDecision({ id: "merge-4", session: "clerk", kind: "approval", ticket: "o/r#4", askFirst: "merge" }));
    expect(await held()).toBe(1);
    // A signature that does not verify leaves the question open, here as on Decisions.
    await w.store.answer("merge-4", { chosen: "disk", by: "page", signature: { credentialId: "k", nonce: "n", assertion: {} } });
    expect(await held()).toBe(1);
    w.setSettled(true);
    expect(await held()).toBe(0);
  });

  it("says the clerk asks in Decisions only while its trust question for that session is open", async () => {
    const w = await world();
    await w.store.post(sampleTrustDecision({ trust: { session: "klyro-worker-o-r-7", role: "worker", folder: "/work/o/r/7", startedAt: "2026-12-10T11:00:00.000Z" } }));
    const now = await w.views.now();
    expect(now.needsYou.filter((n) => n.kind === "session").map((n) => n.text)).toEqual([
      "klyro-worker-o-r-7 waits for you to trust its folder; Klyro's clerk asks in Decisions whether to trust it",
    ]);
  });

  it("lists what needs the owner, the board in status columns, sessions and health", async () => {
    const w = await world();
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.post(sampleDecision({ id: "cache" }));
    await w.store.post(sampleDecision({ id: "merge-4", session: "clerk", kind: "approval", ticket: "o/r#4", pr: "o/r#9", askFirst: "merge", question: "Merge o/r#9 for o/r#4?" }));
    const now = await w.views.now();
    expect(now.needsYou.map((n) => [n.kind, n.text])).toEqual([
      ["decision", "Decision: Which cache should the CLI use?"],
      ["decision", "Decision: Merge o/r#9 for o/r#4?"],
      ["held", "o/r#4 waits for your merge approval: Ticket 4"],
      ["ticket", "o/r#5: two status labels"],
      ["session", "klyro-worker-o-r-7 waits for you to trust its folder"],
    ]);
    // A warning stays on the Health page; only a failed setup check needs the owner here.
    expect(now.health).toContainEqual({ name: "jobs", status: "warn", detail: "clerk not scheduled; run `klyro install`" });
    // Buttons, not commands to type: the trust prompt is answered in the page's terminal.
    expect(now.needsYou[4]?.command).toBe("klyro session attach klyro-worker-o-r-7");
    expect(now.needsYou[4]?.actions).toEqual([{ id: "open-terminal", label: "Open terminal", session: "klyro-worker-o-r-7", role: "worker" }]);
    expect(now.needsYou[3]?.actions).toEqual([{ id: "set-status", label: "Set status", issue: "o/r#5", status: "review" }]);
    // The track requires signatures (the default): the held ticket's approval is the signed answer on Decisions.
    expect(now.needsYou[2]).toMatchObject({ link: "/inbox?id=merge-4" });
    expect(now.needsYou[2]?.actions).toBeUndefined();
    expect(now.tracks[0]?.requireSignature).toBe(true);
    const board = now.tracks[0];
    expect(board?.columns.ready).toEqual([expect.objectContaining({ ref: "o/r#2", blocked: true })]);
    expect(board?.columns.done.map((t) => t.ref)).toEqual(["o/r#6"]);
    expect(now.health.at(-1)).toEqual({ name: "manager o/r#1", status: "ok", detail: "listening; no events waiting" });
  });

  it("reads a dropped board again at once, and keeps its last good copy when that read fails", async () => {
    const w = await world();
    await w.views.now();
    w.views.dropBoard(parseTicketRef("O/R#1"));
    w.setNext(() => {
      throw new Error("bad gateway");
    });
    const [board] = (await w.views.now()).tracks;
    expect(board).toMatchObject({ fresh: false, error: "bad gateway" });
    expect(board?.columns.ready.map((t) => t.ref)).toEqual(["o/r#2"]);
  });

  it("marks a prioritized open ticket, and names the open blockers of an open ticket of any status", async () => {
    const w = await world();
    const urgent = ["klyro:new", "Klyro:Urgent"];
    const blockedBy = [
      { ref: parseTicketRef("o/r#8"), closed: false },
      { ref: parseTicketRef("o/r#9"), closed: true },
    ];
    w.setNext(() =>
      trackView([
        ticket(2, "new", { labels: urgent, blockedBy }),
        ticket(3, "working", { blockersUnread: 2 }),
        ticket(4, "ready", { statusProblem: "two status labels" }),
        ticket(5, "done", { labels: urgent, blockedBy }),
        ticket(6, "done", { labels: ["klyro:done", "klyro:urgent"], closed: false }),
      ]),
    );
    const view = nowSchema.parse(await w.views.now({ refresh: true }));
    const cards = Object.values(view.tracks[0]?.columns ?? {}).flat();
    expect(cards.map(({ ref, urgent, closed, blocked, blockers }) => ({ ref, urgent, closed, blocked, blockers }))).toEqual([
      { ref: "o/r#2", urgent: true, closed: undefined, blocked: false, blockers: { open: ["o/r#8"], unread: 0 } },
      { ref: "o/r#4", urgent: false, closed: undefined, blocked: true, blockers: undefined },
      { ref: "o/r#3", urgent: false, closed: undefined, blocked: false, blockers: { open: [], unread: 2 } },
      { ref: "o/r#5", urgent: false, closed: true, blocked: false, blockers: undefined },
      { ref: "o/r#6", urgent: true, closed: undefined, blocked: false, blockers: undefined },
    ]);
  });

  it("lists a failed setup check in Needs you, and leaves a warning to the Health page", async () => {
    const w = await world();
    w.setExtraChecks([
      { name: "gh", status: "fail", detail: "gh is not signed in" },
      { name: "scanners", status: "warn", detail: "not installed: semgrep (optional)" },
    ]);
    const now = await w.views.now();
    expect(now.needsYou.filter((n) => n.kind === "health").map((n) => [n.text, n.link])).toEqual([["gh: gh is not signed in", "/system?tab=health"]]);
    expect(now.health.filter((h) => h.status === "warn").map((h) => h.name)).toEqual(["jobs", "scanners"]);
  });

  it("lists the github budget check with the setup checks, and a budget that is not ok in Needs you", async () => {
    const w = await world();
    w.setExtraChecks([{ name: GITHUB_BUDGET_CHECK, status: "ok", detail: "graphql 4000/5000 left, resets 13:00 UTC; last hour: 12 calls; top: clerk 12" }]);
    let now = await w.views.now({ refresh: true });
    expect(now.health).toContainEqual({ name: GITHUB_BUDGET_CHECK, status: "ok", detail: "graphql 4000/5000 left, resets 13:00 UTC; last hour: 12 calls; top: clerk 12" });
    expect(now.needsYou.filter((n) => n.kind === "health")).toEqual([]);
    const detail = "graphql 999/5000 left, resets 13:00 UTC; last hour: 40 calls; top: gh pr @ w-1 30, clerk 10";
    w.setExtraChecks([
      { name: GITHUB_BUDGET_CHECK, status: "warn", detail },
      { name: "scanners", status: "warn", detail: "not installed: semgrep (optional)" },
    ]);
    now = await w.views.now({ refresh: true });
    // The budget's warning needs the owner; another setup check's warning stays on the Health page.
    expect(now.needsYou.filter((n) => n.kind === "health").map((n) => [n.text, n.link])).toEqual([[`${GITHUB_BUDGET_CHECK}: ${detail}`, "/system?tab=health"]]);
  });

  it("shows each working ticket's real activity, and a ticket whose worker is gone", async () => {
    const w = await world();
    const since = w.clock.now() - 12 * 60_000;
    w.setNext(() => trackView([ticket(7, "working"), ticket(8, "working"), ticket(9, "review")]));
    w.setSessions([
      session("klyro-manager-o-r-1", "manager", "o/r#1", "running"),
      { ...session("klyro-worker-o-r-7", "worker", "o/r#7", "needs-attention"), activity: { state: "waiting-permission", since, detail: "Claude needs your permission to use Bash" } },
      { ...session("klyro-worker-o-r-9", "worker", "o/r#9", "running"), activity: { state: "working", since } },
    ]);
    const now = await w.views.now();
    const board = now.tracks[0];
    expect(board?.columns.working.map((c) => [c.ref, c.activity?.state])).toEqual([
      ["o/r#7", "waiting-permission"],
      ["o/r#8", "no-worker"],
    ]);
    expect(activityText(board?.columns.working[0]?.activity ?? { state: "" }, w.clock.now())).toBe("waiting for permission 12 min: Claude needs your permission to use Bash");
    expect(board?.columns.review[0]?.activity?.state).toBe("working");
    expect(now.sessions.find((s) => s.name === "klyro-worker-o-r-7")?.activity).toEqual({
      state: "waiting-permission",
      since: new Date(since).toISOString(),
      detail: "Claude needs your permission to use Bash",
    });
    // A worker's prompt goes to its manager first: it is not in Needs you until the clerk raises it.
    expect(now.needsYou.filter((n) => n.kind === "session")).toEqual([]);
  });

  it("lists what the clerk raised only while the worker is still in that state", async () => {
    const w = await world();
    const since = w.clock.now() - 40 * 60_000;
    const stuck = { ...session("klyro-worker-o-r-7", "worker", "o/r#7", "running"), activity: { state: "stalled" as const, since, detail: "an account or billing problem" } };
    w.setSessions([session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), stuck]);
    w.setEscalations([
      { track: "o/r#1", ticket: "o/r#7", session: "klyro-worker-o-r-7", state: "stalled", since, at: w.clock.now(), text: "o/r#7: worker stalled 40 min: an account or billing problem; only you can fix it" },
    ]);
    const raised = (await w.views.now()).needsYou.filter((n) => n.kind === "session");
    expect(raised).toEqual([
      {
        kind: "session",
        text: "o/r#7: worker stalled 40 min: an account or billing problem; only you can fix it. Open its terminal, fix the login if it asks for one, and tell it to carry on.",
        id: "session:klyro-worker-o-r-7",
        label: "Stalled worker",
        title: "Get the worker on o/r#7 going again?",
        track: "o/r#1",
        ticket: "o/r#7",
        since: new Date(since).toISOString(),
        actions: [
          { id: "open-terminal", label: "Open terminal", session: "klyro-worker-o-r-7", role: "worker" },
          { id: "peek", label: "Peek", session: "klyro-worker-o-r-7", role: "worker" },
          { id: "send", label: "Send message", session: "klyro-worker-o-r-7", role: "worker" },
        ],
        related: [
          { kind: "worker-session", label: "klyro-worker-o-r-7", href: "/sessions?session=klyro-worker-o-r-7" },
          { kind: "track", label: "Track", missing: "no track recorded" },
          { kind: "ticket", label: "o/r#7", href: "https://github.com/o/r/issues/7" },
          { kind: "manager-session", label: "Manager session", missing: "no manager running" },
          { kind: "change", label: "PR", missing: "no PR known to Klyro" },
        ],
      },
    ]);
    // It moved on: the item drops off before the clerk's next run.
    w.setSessions([session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), { ...stuck, activity: { state: "working", since: w.clock.now() } }]);
    expect((await w.views.now()).needsYou.filter((n) => n.kind === "session")).toEqual([]);
  });

  it("lists a merge question the clerk could not post, linking its PR, though no session is named clerk", async () => {
    const w = await world();
    const since = w.clock.now() - 40 * 60_000;
    const moved = { ...session("klyro-worker-o-r-7", "worker", "o/r#7", "running"), activity: { state: "working" as const, since: w.clock.now() } };
    w.setSessions([moved]);
    // Built by the clerk's own writer, so a change to its wording breaks this test.
    const text = failedQuestionText("o/r#10", "o/r#2", "x");
    w.setEscalations([
      { track: "o/r#1", ticket: "o/r#2", session: "clerk", state: "merge-question-failed", since: 0, at: w.clock.now() - 25 * 60_000, text, reason: "x" },
      // A worker that moved on since the clerk raised it still shows nothing.
      { track: "o/r#1", ticket: "o/r#7", session: "klyro-worker-o-r-7", state: "quiet", since, at: w.clock.now(), text: "o/r#7: worker quiet for 40 min" },
    ]);
    const now = await w.views.now();
    const needs = now.needsYou;
    const raised = needs.filter((n) => n.link === "https://github.com/o/r/pull/10");
    expect(raised).toEqual([
      {
        kind: "ticket",
        text: "Ticket 2 (r#2): PR r#10, raised 25 min ago. The merge question for o/r#2 could not be posted to the inbox (x). Klyro asks again on each clerk run; tell the track's manager if it keeps failing.",
        id: "merge-question:o/r#10",
        label: "Merge",
        title: "Klyro could not ask you to merge Ticket 2",
        track: "o/r#1",
        ticket: "o/r#2",
        link: "https://github.com/o/r/pull/10",
        parts: {
          before: "Ticket 2 (r#2): PR ",
          ref: "r#10",
          after: ", raised 25 min ago.",
          reason: ["The merge question for o/r#2 could not be posted to the inbox (x).", "Klyro asks again on each clerk run; tell the track's manager if it keeps failing."],
        },
        related: [
          { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
          { kind: "ticket", label: "o/r#2", href: "https://github.com/o/r/issues/2" },
          { kind: "worker-session", label: "Worker session", missing: "no worker running" },
          { kind: "change", label: "o/r#10", href: "https://github.com/o/r/pull/10" },
        ],
      },
    ]);
    expect(raised[0]).not.toHaveProperty("actions");
    expect(raised[0]?.text).toBe(joined(raised[0]!.parts!));
    expect(() => nowSchema.parse(now)).not.toThrow();
    expect(needs.some((n) => n.text.startsWith("o/r#7: worker quiet"))).toBe(false);
  });

  it("shows an accept of a held finding the clerk could not finish, with its own text, linked to the PR", async () => {
    const w = await world();
    const text = findingStuckText("o/r#10", "finding-abc-0123456789", "abc");
    w.setEscalations([{ track: "o/r#1", ticket: "o/r#2", session: "clerk", state: "finding-action-failed", since: 0, at: w.clock.now() - 25 * 60_000, text }]);
    const now = await w.views.now();
    const raised = now.needsYou.filter((n) => n.link === "https://github.com/o/r/pull/10");
    expect(raised).toHaveLength(1);
    expect(raised[0]?.text).toBe(`${text} (raised 25 min ago).`);
    expect(raised[0]?.text).not.toContain("asks again");
  });

  it("shows the clerk's review-stuck escalation with what to do, linked to the PR", async () => {
    const w = await world();
    const text = "o/r#10: o/r#2 waits in review with no approval on aaaaaaa (review required)";
    w.setEscalations([{ track: "o/r#1", ticket: "o/r#2", session: "clerk", state: "review-stuck", since: 0, at: w.clock.now() - 25 * 60_000, text }]);
    const now = await w.views.now();
    const raised = now.needsYou.filter((n) => n.link === "https://github.com/o/r/pull/10");
    expect(raised).toEqual([
      {
        kind: "ticket",
        text: "Ticket 2 (r#2): PR r#10, raised 25 min ago. The PR's review could not be read (no GitHub reader). Open the PR to accept a finding, or tell the track's manager what the worker should do.",
        id: "review:o/r#10",
        label: "Stuck review",
        title: "Get the review of Ticket 2 going again?",
        track: "o/r#1",
        ticket: "o/r#2",
        since: new Date(0).toISOString(),
        link: "https://github.com/o/r/pull/10",
        parts: {
          before: "Ticket 2 (r#2): PR ",
          ref: "r#10",
          after: ", raised 25 min ago.",
          reason: ["The PR's review could not be read (no GitHub reader).", "Open the PR to accept a finding, or tell the track's manager what the worker should do."],
        },
        related: [
          { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
          { kind: "ticket", label: "o/r#2", href: "https://github.com/o/r/issues/2" },
          { kind: "worker-session", label: "Worker session", missing: "no worker running" },
          { kind: "change", label: "o/r#10", href: "https://github.com/o/r/pull/10" },
        ],
      },
    ]);
    expect(raised[0]?.text).toBe(joined(raised[0]!.parts!));
    expect(() => nowSchema.parse(now)).not.toThrow();
  });

  it("warns at once when the manager itself waits on a prompt or went quiet", async () => {
    const w = await world();
    w.setSessions([
      { ...session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), activity: { state: "waiting-input", since: w.clock.now() - 5 * 60_000, detail: "Which cache?" } },
    ]);
    const now = await w.views.now();
    expect(now.health.at(-1)).toEqual({
      name: "manager o/r#1",
      status: "warn",
      detail: "klyro-manager-o-r-1 is waiting for an answer 5 min: Which cache?; it handles no events until this clears",
      actions: [
        { id: "open-terminal", label: "Open terminal", session: "klyro-manager-o-r-1", role: "manager" },
        { id: "peek", label: "Peek", session: "klyro-manager-o-r-1", role: "manager" },
        { id: "send", label: "Send message", session: "klyro-manager-o-r-1", role: "manager" },
      ],
    });
    // The Needs-you item carries the same buttons.
    expect(now.needsYou.find((n) => n.text.startsWith("manager o/r#1:"))?.actions?.map((a) => a.id)).toEqual(["open-terminal", "peek", "send"]);
    expect(now.needsYou.some((n) => n.text.startsWith("manager o/r#1: klyro-manager-o-r-1 is waiting for an answer"))).toBe(true);
  });

  it("shows a manager and a triage session that stalled on an API error at once", async () => {
    const w = await world();
    const activity = { state: "stalled" as const, since: w.clock.now() - 60_000, detail: "a login problem", failure: { retries: 0, runAt: w.clock.now() - 60_000, ownerOnly: true, error: "authentication_failed" as const } };
    w.setSessions([
      { ...session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), activity },
      { record: { name: "klyro-triage", role: "triage", ref: "friction", cwd: "/tmp", startedAt: new Date(0).toISOString() }, state: "running", activity },
    ]);
    const now = await w.views.now();
    expect(now.health.at(-1)).toMatchObject({ status: "warn", detail: "klyro-manager-o-r-1 is stalled 1 min: a login problem; it handles no events until this clears" });
    // One sign-in clears both, so they share one item.
    const about = now.needsYou.filter((n) => /login|stalled/.test(n.text));
    expect(about.map((n) => n.text)).toEqual([
      "2 sessions stopped on a login problem. Sign in again in the terminal of any one of them; Klyro then tells each to carry on at its next clerk run, unless a line is typed in its prompt: send or clear that yourself.",
    ]);
    expect(about[0]?.actions?.map((a) => a.id)).toEqual(["open-terminal", "peek"]);
    expect(about[0]?.related?.map((r) => r.label)).toEqual(["klyro-manager-o-r-1"]);
    // The page's JSON keeps to the API's activity fields.
    expect(now.sessions[0]?.activity).toEqual({ state: "stalled", since: new Date(activity.since).toISOString(), detail: "a login problem" });
  });

  it("counts on the login item only sessions the clerk will tell to carry on", async () => {
    const w = await world();
    const since = w.clock.now() - 60_000;
    const activity = { state: "stalled" as const, since, detail: "a login problem", failure: { retries: 0, runAt: since, ownerOnly: true, error: "authentication_failed" as const } };
    const ticketState = (closed: boolean) => ({ track: "o/r#1", status: "working", closed, ciPending: false });
    w.setTickets({ "o/r#2": ticketState(false), "o/r#3": ticketState(true) });
    w.setSessions([
      { ...session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), activity },
      { ...session("klyro-worker-o-r-2", "worker", "o/r#2", "running"), activity },
      { ...session("klyro-worker-o-r-3", "worker", "o/r#3", "running"), activity },
    ]);
    const login = async () => (await w.views.now()).needsYou.map((n) => n.text).filter((t) => /login|stalled/.test(t));
    expect(await login()).toEqual([expect.stringMatching(/^2 sessions stopped on a login problem\./)]);
    // The clerk writes to running sessions only: another one is not on the shared item.
    w.setSessions([
      { ...session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), activity },
      { ...session("klyro-worker-o-r-2", "worker", "o/r#2", "needs-attention"), activity },
    ]);
    expect(await login()).toEqual([expect.stringMatching(/^1 session stopped on a login problem\./)]);
    // Nothing on a paused track is told to carry on, so nothing asks for a sign-in either.
    await w.registry.setSwitch(parseTicketRef("o/r#1"), "paused", "true");
    expect(await login()).toEqual([]);
  });

  it("shows a stalled manager and triage session of another error one by one", async () => {
    const w = await world();
    const activity = { state: "stalled" as const, since: w.clock.now() - 60_000, detail: "an API error" };
    w.setSessions([
      { ...session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), activity },
      { record: { name: "klyro-triage", role: "triage", ref: "friction", cwd: "/tmp", startedAt: new Date(0).toISOString() }, state: "running", activity },
    ]);
    const texts = (await w.views.now()).needsYou.map((n) => n.text).filter((t) => t.includes("stalled"));
    expect(texts).toEqual([
      "klyro-triage is stalled 1 min: an API error. Open its terminal, fix the login if it asks for one, and tell it to carry on.",
      "manager o/r#1: klyro-manager-o-r-1 is stalled 1 min: an API error; it handles no events until this clears",
    ]);
  });

  it("gives a stuck worker only its manager can help no item, and counts it on a stuck manager's", async () => {
    const w = await world();
    const since = w.clock.now() - 60_000;
    const worker: SessionView = { ...session("klyro-worker-o-r-2", "worker", "o/r#2", "running"), activity: { state: "waiting-manager", since, detail: "Which cache?" } };
    const manager = (activity: NonNullable<SessionView["activity"]>): SessionView => ({ ...session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), activity });
    w.setEscalations([{ track: "o/r#1", ticket: "o/r#2", session: "klyro-worker-o-r-2", state: "waiting-manager", since, at: since, text: "o/r#2: worker waiting on manager", forManager: true }]);
    const texts = async () => (await w.views.now()).needsYou.map((n) => n.text).filter((t) => /worker|manager|login/.test(t));
    w.setSessions([worker, manager({ state: "stalled", since, detail: "an API error" })]);
    expect(await texts()).toEqual(["manager o/r#1: klyro-manager-o-r-1 is stalled 1 min: an API error; it handles no events until this clears; 1 stuck worker waits on it"]);
    w.setSessions([worker]);
    expect(await texts()).toEqual(["manager o/r#1: no manager is running; 1 stuck worker waits on it"]);
    // Stopped on a login problem, the manager is on the shared item.
    w.setSessions([worker, manager({ state: "stalled", since, detail: "a login problem", failure: { retries: 0, runAt: since, ownerOnly: true, error: "authentication_failed" } })]);
    expect(await texts()).toEqual([expect.stringMatching(/^1 session stopped on a login problem\. Sign in again in its terminal;/)]);
    // A manager that listens: the Health page names the worker, and Now shows nothing.
    w.setSessions([worker, manager({ state: "idle", since })]);
    expect(await texts()).toEqual([]);
    // Nor does one the watchdog has no cause for.
    w.setEscalations([]);
    w.setStalls(() => [{ cause: "unclassified", ownerOnly: false, track: "o/r#1", session: "klyro-worker-o-r-2", role: "worker", ticket: "o/r#2", since, fixes: 0 }]);
    expect(await texts()).toEqual([]);
  });

  it("offers to approve a held ticket's merge on a track that does not require signatures", async () => {
    const w = await world();
    await w.registry.setSwitch(parseTicketRef("o/r#1"), "requireSignature", "false");
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.post(sampleDecision({ id: "merge-4", session: "clerk", kind: "approval", ticket: "o/r#4", pr: "o/r#9", askFirst: "merge", question: "Merge o/r#9 for o/r#4?" }));
    const now = await w.views.now();
    expect(now.tracks[0]?.requireSignature).toBe(false);
    expect(now.needsYou.find((n) => n.kind === "held")?.actions).toEqual([{ id: "approve-merge", label: "Approve merge", issue: "o/r#4" }]);
  });

  it("counts a manager's unhandled events, and warns when a track has no manager", async () => {
    const w = await world();
    await w.events.append(parseTicketRef("o/r#1"), [{ type: "pr-opened", detail: "x" }, { type: "ci-failed", detail: "y" }]);
    await w.events.setCursor(parseTicketRef("o/r#1"), 1);
    expect((await w.views.now()).health.at(-1)?.detail).toBe("listening; 1 event not handled yet");
    w.setSessions([]);
    const health = (await w.views.now()).health.at(-1);
    expect(health).toEqual({ name: "manager o/r#1", status: "warn", detail: "no manager is running", actions: [{ id: "start-manager", label: "Start manager", issue: "o/r#1" }] });
  });

  it("reads each track from GitHub at most once a minute, and keeps the last good copy on an error", async () => {
    const w = await world();
    await w.views.now();
    await w.views.now();
    expect(w.reads()).toBe(1);
    w.clock.advance(TRACK_TTL_MS);
    w.setNext(() => {
      throw new Error("GitHub is down");
    });
    const board = (await w.views.now()).tracks[0];
    expect(w.reads()).toBe(2);
    expect(board).toMatchObject({ error: "GitHub is down", title: "Cache work" });
    expect(board?.columns.held).toHaveLength(1);
    // Refresh reads again at once; without it, setup checks run again only after their own interval.
    await w.views.now({ refresh: true });
    expect(w.reads()).toBe(3);
    expect(w.doctorRuns()).toBe(2);
    await w.views.now();
    expect(w.doctorRuns()).toBe(2);
    w.clock.advance(HEALTH_TTL_MS);
    await w.views.now();
    expect(w.doctorRuns()).toBe(3);
  });

  it("runs the setup checks once for reads that come at the same time, but again for a refresh", async () => {
    const w = await world();
    const [first, second] = await Promise.all([w.views.checks(false), w.views.checks(false)]);
    expect(w.doctorRuns()).toBe(1);
    expect(second).toBe(first);
    w.clock.advance(HEALTH_TTL_MS);
    await Promise.all([w.views.checks(false), w.views.checks(true)]);
    expect(w.doctorRuns()).toBe(3);
  });
});

describe("Shipped view", () => {
  it("groups merges of the last seven days by day in the owner's time zone, newest first", async () => {
    const w = await world();
    const track = parseTicketRef("o/r#1");
    const at = (iso: string) => (w.clock.time = Date.parse(iso));
    at("2026-12-01T10:00:00Z");
    await w.events.append(track, [{ type: "merged", ticket: "o/r#9", pr: "o/r#19", detail: "too old" }]);
    at("2026-12-09T21:30:00Z"); // 23:30 in Sofia, 9 December
    await w.events.append(track, [{ type: "merged", ticket: "o/r#6", pr: "o/r#16", detail: "o/r#16 merged; o/r#6 is done" }]);
    at("2026-12-09T22:30:00Z"); // 00:30 in Sofia, 10 December
    await w.events.append(track, [{ type: "merged", ticket: "o/r#7", pr: "o/r#17", detail: "o/r#17 merged; o/r#7 is done" }, { type: "pr-opened", detail: "not a merge" }]);
    at("2026-12-10T12:00:00Z");
    await w.views.now(); // reads the board, so titles are known

    const shipped = await w.views.shipped();
    expect(shipped.total).toBe(2);
    expect(shipped.days.map((d) => [d.date, d.items.map((i) => i.ticket)])).toEqual([
      ["2026-12-10", ["o/r#7"]],
      ["2026-12-09", ["o/r#6"]],
    ]);
    expect(shipped.days[1]?.items[0]?.title).toBe("Ticket 6");
  });
});

describe("settings", () => {
  it("quotes commands only where the shell needs it", () => {
    expect(shellQuote("o/r#1")).toBe("o/r#1");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(changeCommand({ kind: "config", key: "sessions.worker.model", value: "claude-opus-5-5" })).toBe("klyro config set sessions.worker.model claude-opus-5-5");
  });

  it("logs changes from the terminal too, and keeps both of two changes made at once", async () => {
    const paths = await tempPaths();
    let output = "";
    const klyro = async (...argv: string[]) => {
      const program = buildProgram({
        env: {},
        paths,
        run: async () => ({ code: 0, stdout: "", stderr: "" }),
        out: (text) => {
          output += text;
        },
        fail: () => {},
        interactive: async () => 0,
        clock: new FakeClock(),
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", ...argv]);
    };
    await klyro("config", "set", "maxWorkingSessions", "4");
    expect(output).toBe("maxWorkingSessions = 4\n");
    const registry = new TrackRegistry(join(paths.configDir, "tracks.json"));
    await registry.add(parseTicketRef("o/r#1"), new Date(0));
    await Promise.all([registry.setSwitch(parseTicketRef("o/r#1"), "paused", "true"), registry.setSwitch(parseTicketRef("o/r#1"), "readyFloor", "4")]);
    expect((await registry.get(parseTicketRef("o/r#1")))?.switches).toMatchObject({ paused: true, readyFloor: 4 });
    await klyro("track", "set", "o/r#1", "autoMerge", "true");
    const log = (await readFile(join(paths.stateDir, "settings.log"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { by: string; command: string });
    expect(log.map((l) => [l.by, l.command])).toEqual([
      ["cli", "klyro config set maxWorkingSessions 4"],
      ["cli", "klyro track set o/r#1 autoMerge true"],
    ]);
  });
});

describe("Settings view: looser gates", () => {
  it("names each track's gate that is looser than its default, and what loosens it", async () => {
    const looser = async (w: Awaited<ReturnType<typeof world>>) => (await w.views.settings()).tracks.map((t) => t.looser);
    const w = await world();
    expect(await looser(w)).toEqual([[]]);
    await w.registry.setSwitch(parseTicketRef("o/r#1"), "requireSignature", "false");
    expect(await looser(w)).toEqual([[{ name: "requireSignature", from: "track" }]]);
    expect(await looser(await world({ config: { gates: { autoMerge: true } } }))).toEqual([[{ name: "autoMerge", from: "gates" }]]);
  });
});

describe("Settings view: runtimes", () => {
  it("gives each role its configured runtime, null by default, and the configured ids", async () => {
    const view = (await (await world()).views.settings()).settings;
    expect([view.manager.runtime, view.worker.runtime, view.triage.runtime]).toEqual([null, null, null]);
    expect(view.runtimes).toEqual({ ids: ["claude-code"], sessionIds: ["claude-code"], helperIds: ["claude-code"], default: "claude-code", blindPick: null });
  });

  it("offers a one-shot runtime to the blind pick and to no session role", async () => {
    const w = await world({ config: { runtimes: { desk: { kind: "local-pi", local: { server: "rec", model: "flint" } } } } });
    const { runtimes } = (await w.views.settings()).settings;
    expect(runtimes).toMatchObject({ ids: ["claude-code", "desk"], sessionIds: ["claude-code"] });
  });

  it("offers a read-only helper exactly the configured runtimes a config that binds it loads with", async () => {
    const runtimesConfig = { second: { kind: "claude-code" }, desk: { kind: "local-pi", local: { server: "rec", model: "flint" } }, cx: { kind: "codex" } };
    const { ids, helperIds } = (await (await world({ config: { runtimes: runtimesConfig } })).views.settings()).settings.runtimes;
    expect(ids).toEqual(["claude-code", "second", "desk", "cx"]);
    const loads = (id: string) => {
      try {
        parseConfig({ runtimes: runtimesConfig, sessions: { agentRuntimes: { "klyro-code-reviewer": id } } });
        return true;
      } catch {
        return false;
      }
    };
    expect(helperIds).toEqual(ids.filter(loads));
    expect(helperIds).toEqual(expect.arrayContaining(["claude-code", "second"]));
    expect(helperIds).not.toContain("desk");
  });

  it("offers a codex runtime to no session role, also while a helper is bound to it", async () => {
    const w = await world({ config: { runtimes: { cx: { kind: "codex" } }, sessions: { agentRuntimes: { "klyro-code-reviewer": "cx" } } } });
    expect((await w.views.settings()).settings.runtimes).toMatchObject({ ids: ["claude-code", "cx"], sessionIds: ["claude-code"] });
  });

  it("keeps a role's own runtime apart from the effective one in its choices", async () => {
    const w = await world({ config: { runtimes: { second: { kind: "claude-code" } }, sessions: { worker: { runtime: "second" } } } });
    const view = (await w.views.settings()).settings;
    expect(view.worker.runtime).toBe("second");
    expect(view.worker.choices.runtime).toBe("second");
    expect(view.runtimes.ids).toEqual(["claude-code", "second"]);
    expect(view.manager.runtime).toBeNull();
    expect(view.manager.choices.runtime).toBe("claude-code");
  });
});

describe("Now view: held tickets", () => {
  const MERGE_OPTIONS = [
    { id: "merge", label: "Merge it", effect: "The clerk merges the PR", example: "o/r#9 merges on the next run" },
    { id: "hold", label: "Hold it", effect: "The ticket stays held", example: "o/r#9 stays open" },
  ];
  const mergeQuestion = (id: string, extra: Record<string, unknown> = {}) =>
    sampleDecision({ id, session: "clerk", kind: "approval", ticket: "o/r#4", pr: "o/r#9", askFirst: "merge", question: `Merge o/r#9 for o/r#4? (${id})`, options: MERGE_OPTIONS, recommended: "merge", ...extra });
  const heldItems = async (w: Awaited<ReturnType<typeof world>>) => {
    const now = await w.views.now();
    const items = now.needsYou.filter((n) => n.kind === "held");
    // No held item ever links to the bare Decisions list.
    for (const item of items) expect(item.link).not.toBe("/inbox");
    // A held item that opens a merge question lists that same question last.
    for (const item of items) if (item.link?.startsWith("/inbox?id=")) expect(item.related?.at(-1)?.href).toBe(item.link);
    return { items, card: now.tracks[0]?.columns.held.find((c) => c.ref === "o/r#4") };
  };

  it("links a ticket the clerk holds to its open merge question", async () => {
    const w = await world();
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.post(mergeQuestion("merge-4"));
    const { items, card } = await heldItems(w);
    expect(items).toEqual([
      {
        kind: "held",
        text: "o/r#4 waits for your merge approval: Ticket 4",
        link: "/inbox?id=merge-4",
        id: "held:o/r#4",
        label: "Merge",
        title: "Merge Ticket 4?",
        track: "o/r#1",
        ticket: "o/r#4",
        decision: "merge-4",
        related: [
          { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
          { kind: "ticket", label: "o/r#4", href: "https://github.com/o/r/issues/4" },
          { kind: "worker-session", label: "Worker session", missing: "no worker running" },
          { kind: "change", label: "PR", missing: "no PR known to Klyro" },
          { kind: "decision", label: "merge-4", href: "/inbox?id=merge-4" },
        ],
      },
    ]);
    expect(card?.heldReason).toBe("waits for your merge approval");
  });

  it("offers Approve merge for a ticket the clerk holds on a track without signatures", async () => {
    const w = await world();
    await w.registry.setSwitch(parseTicketRef("o/r#1"), "requireSignature", "false");
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.post(mergeQuestion("merge-4"));
    const { items } = await heldItems(w);
    expect(items[0]?.actions).toEqual([{ id: "approve-merge", label: "Approve merge", issue: "o/r#4" }]);
  });

  it("ignores a forged merge question for a ticket the clerk does not hold", async () => {
    const w = await world();
    await w.registry.setSwitch(parseTicketRef("o/r#1"), "requireSignature", "false");
    await w.store.post(mergeQuestion("merge-4"));
    const { items, card } = await heldItems(w);
    expect(items).toEqual([]);
    expect(card).toBeDefined();
    expect(card?.heldReason).toBeUndefined();
    expect(card?.related?.some((l) => l.kind === "decision")).toBe(false);
  });

  it("leaves out a held ticket with no clerk hold and no decision", async () => {
    const w = await world();
    const { items, card } = await heldItems(w);
    expect(items).toEqual([]);
    expect(card?.heldReason).toBeUndefined();
  });

  it("says a ticket parked by the owner's answer is held after it", async () => {
    const w = await world();
    await w.store.post(
      sampleDecision({
        id: "park-4",
        ticket: "o/r#4",
        options: [
          { id: "park", label: "Park it", effect: "The ticket waits", example: "o/r#4 stays held" },
          { id: "go", label: "Go on", effect: "The worker carries on", example: "o/r#4 moves to ready" },
        ],
        recommended: "park",
      }),
    );
    await w.store.answer("park-4", { chosen: "park", note: "Park the withdraw for now", by: "page" });
    const { items, card } = await heldItems(w);
    expect(items).toEqual([]);
    expect(card?.heldReason).toBe("held after your answer to park-4: Park it - Park the withdraw for now");
  });

  it("drops a ticket the owner answered Hold it on, and says so on the board", async () => {
    const w = await world();
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.post(mergeQuestion("merge-4"));
    await w.store.answer("merge-4", { chosen: "hold", by: "page" });
    await w.store.acted("merge-4", "hold");
    const { items, card } = await heldItems(w);
    expect(items).toEqual([]);
    expect(card?.heldReason).toBe("held after your answer to merge-4: Hold it");
  });

  it("drops a ticket whose recorded merge question was withdrawn", async () => {
    const w = await world();
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-3" }]]);
    await w.store.post(mergeQuestion("merge-3"));
    await w.store.withdraw("merge-3", "a new push");
    const { items, card } = await heldItems(w);
    expect(items).toEqual([]);
    expect(card?.heldReason).toBeUndefined();
  });

  it("drops the item once the PR's current head has the unsigned go-ahead, only on a track without signatures", async () => {
    const w = await world();
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4", approved: true }]]);
    await w.store.post(mergeQuestion("merge-4"));
    expect((await heldItems(w)).items.map((i) => i.link)).toEqual(["/inbox?id=merge-4"]);
    await w.registry.setSwitch(parseTicketRef("o/r#1"), "requireSignature", "false");
    const { items, card } = await heldItems(w);
    expect(items).toEqual([]);
    expect(card?.heldReason).toBeUndefined();
  });

  it("links to the recorded merge question, not a newer one", async () => {
    const w = await world();
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.post(mergeQuestion("merge-4"));
    w.clock.advance(60_000);
    await w.store.post(mergeQuestion("merge-4b"));
    const { items } = await heldItems(w);
    expect(items.map((i) => i.link)).toEqual(["/inbox?id=merge-4"]);
    expect(items[0]?.related?.at(-1)).toEqual({ kind: "decision", label: "merge-4", href: "/inbox?id=merge-4" });
    expect(items[0]?.related?.some((l) => l.label === "merge-4b")).toBe(false);
  });

  it("keeps the recorded question's link when a newer look-alike about the same PR is posted, answered and acted on", async () => {
    const w = await world();
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.post(mergeQuestion("merge-4"));
    w.clock.advance(60_000);
    await w.store.post(mergeQuestion("merge-4z"));
    expect((await heldItems(w)).items.map((i) => i.link)).toEqual(["/inbox?id=merge-4"]);
    await w.store.answer("merge-4z", { chosen: "hold", by: "page" });
    await w.store.acted("merge-4z", "hold");
    expect((await heldItems(w)).items.map((i) => i.link)).toEqual(["/inbox?id=merge-4"]);
  });

  it("skips a held ticket only on a settled answer to the recorded question", async () => {
    const w = await world();
    w.setSettled(true);
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.post(mergeQuestion("merge-4"));
    await w.store.post(mergeQuestion("merge-4z"));
    await w.store.answer("merge-4z", { chosen: "merge", by: "page" });
    expect((await heldItems(w)).items.map((i) => i.link)).toEqual(["/inbox?id=merge-4"]);
    // A hold with no recorded question is never skipped either.
    w.setMergeHolds([["o/r#4", { pr: "o/r#9" }]]);
    expect((await heldItems(w)).items.map((i) => i.link)).toEqual(["https://github.com/o/r/pull/9"]);
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.answer("merge-4", { chosen: "merge", by: "page" });
    expect((await heldItems(w)).items).toEqual([]);
  });

  it("links to the PR or the ticket, never a merge question, when the hold records no question", async () => {
    const w = await world();
    await w.store.post(mergeQuestion("merge-4"));
    w.setMergeHolds([["o/r#4", { pr: "o/r#9" }]]);
    expect((await heldItems(w)).items.map((i) => i.link)).toEqual(["https://github.com/o/r/pull/9"]);
    w.setMergeHolds([["o/r#4", {}]]);
    expect((await heldItems(w)).items.map((i) => i.link)).toEqual(["https://github.com/o/r/issues/4"]);
  });

  it("links to the PR when the recorded question is not in the store, and drops the ticket once it was acted on as merge", async () => {
    const w = await world();
    await w.store.post(mergeQuestion("merge-4"));
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-gone" }]]);
    expect((await heldItems(w)).items.map((i) => i.link)).toEqual(["https://github.com/o/r/pull/9"]);
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.answer("merge-4", { chosen: "merge", by: "page" });
    await w.store.acted("merge-4", "merge");
    const { items, card } = await heldItems(w);
    expect(items).toEqual([]);
    expect(card?.heldReason).toBe("held after your answer to merge-4: Merge it");
  });

  it("never links to a newer look-alike merge question about another PR", async () => {
    const w = await world();
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.post(mergeQuestion("merge-4"));
    w.clock.advance(60_000);
    await w.store.post(mergeQuestion("merge-4x", { pr: "o/r#10", question: "Merge o/r#10 for o/r#4?" }));
    const { items } = await heldItems(w);
    expect(items.map((i) => i.link)).toEqual(["/inbox?id=merge-4"]);
    expect(items[0]?.related?.at(-1)).toEqual({ kind: "decision", label: "merge-4", href: "/inbox?id=merge-4" });
    expect(JSON.stringify(items[0]?.related)).not.toContain("merge-4x");
    // A look-alike answered "hold" and marked acted on does not hide the clerk's hold either.
    await w.store.answer("merge-4x", { chosen: "hold", by: "page" });
    await w.store.acted("merge-4x", "hold");
    expect((await heldItems(w)).items.map((i) => i.link)).toEqual(["/inbox?id=merge-4"]);
  });

  it("keeps the merge question in a held item's links once answered and not yet acted on", async () => {
    const w = await world();
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.post(mergeQuestion("merge-4"));
    await w.store.answer("merge-4", { chosen: "merge", by: "page" });
    const { items } = await heldItems(w);
    expect(items.map((i) => i.link)).toEqual(["/inbox?id=merge-4"]);
    expect(items[0]?.related?.at(-1)).toEqual({ kind: "decision", label: "merge-4", href: "/inbox?id=merge-4" });
  });

  it("links to the PR, not a merge question, when the clerk recorded no PR or another one", async () => {
    const w = await world();
    await w.store.post(mergeQuestion("merge-4x", { pr: "o/r#10", question: "Merge o/r#10 for o/r#4?" }));
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    expect((await heldItems(w)).items.map((i) => i.link)).toEqual(["https://github.com/o/r/pull/9"]);
    w.setMergeHolds([["o/r#4", {}]]);
    expect((await heldItems(w)).items.map((i) => i.link)).toEqual(["https://github.com/o/r/issues/4"]);
  });

  it("links to the recorded PR, or the ticket when there is none or it does not read", async () => {
    const w = await world();
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    expect((await heldItems(w)).items.map((i) => i.link)).toEqual(["https://github.com/o/r/pull/9"]);
    w.setMergeHolds([["o/r#4", {}]]);
    expect((await heldItems(w)).items.map((i) => i.link)).toEqual(["https://github.com/o/r/issues/4"]);
    w.setMergeHolds([["o/r#4", { pr: "not a ref" }]]);
    expect((await heldItems(w)).items.map((i) => i.link)).toEqual(["https://github.com/o/r/issues/4"]);
  });

  it("shows no held item when the clerk's record cannot be read", async () => {
    const w = await world();
    w.failMergeHolds();
    await w.store.post(mergeQuestion("merge-4"));
    const { items, card } = await heldItems(w);
    expect(items).toEqual([]);
    expect(card?.heldReason).toBeUndefined();
    expect((await w.views.now()).needsYou.filter((n) => n.kind === "health").map((n) => n.text)).toContain(
      "The clerk's record (clerk.json) could not be read: clerk.json could not be read. Held tickets that wait for your merge approval do not show here until it can.",
    );
  });

  it("still answers, and says so, when the clerk's record fails with something not an Error", async () => {
    const w = await world();
    w.failMergeHolds(null);
    const now = await w.views.now();
    expect(now.needsYou.filter((n) => n.kind === "held")).toEqual([]);
    expect(now.needsYou.map((n) => n.text)).toContain(
      "The clerk's record (clerk.json) could not be read: null. Held tickets that wait for your merge approval do not show here until it can.",
    );
  });

  it("puts the held reason on a copy, never on the kept board", async () => {
    const w = await world();
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.post(mergeQuestion("merge-4"));
    expect((await heldItems(w)).card?.heldReason).toBe("waits for your merge approval");
    w.setMergeHolds([]);
    const reads = w.reads();
    const { card } = await heldItems(w);
    expect(w.reads()).toBe(reads);
    expect(card?.heldReason).toBeUndefined();
  });

  it("cuts a long note to 200 characters", async () => {
    const w = await world();
    await w.store.post(sampleDecision({ id: "park-4", ticket: "o/r#4" }));
    await w.store.answer("park-4", { chosen: "disk", note: "a".repeat(250), by: "page" });
    const reason = (await heldItems(w)).card?.heldReason ?? "";
    const note = reason.slice(reason.indexOf(" - ") + 3);
    expect(reason.startsWith("held after your answer to park-4: Cache on disk - ")).toBe(true);
    expect(note).toHaveLength(200);
    expect(note.endsWith("...")).toBe(true);
  });
});

describe("Now view: related links", () => {
  const track = parseTicketRef("o/r#1");
  type Related = NonNullable<TicketCard["related"]>;

  async function relatedOf(w: Awaited<ReturnType<typeof world>>, ref: string): Promise<Related> {
    const now = await w.views.now();
    for (const board of now.tracks) {
      for (const cards of Object.values(board.columns)) {
        const card = cards.find((c) => c.ref === ref);
        if (card !== undefined) return card.related ?? [];
      }
    }
    throw new Error(`no card ${ref}`);
  }

  const change = (related: Related) => related.find((r) => r.kind === "change");

  it("lists a review ticket's track, issue, worker session and open PR, in order", async () => {
    const w = await world();
    w.setSessions([session("klyro-worker-o-r-5", "worker", "o/r#5", "running")]);
    w.setOpenPulls([["o/r#5", "o/r#15"]]);
    expect(await relatedOf(w, "o/r#5")).toEqual([
      { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
      { kind: "ticket", label: "o/r#5", href: "https://github.com/o/r/issues/5" },
      { kind: "worker-session", label: "klyro-worker-o-r-5", href: "/sessions?session=klyro-worker-o-r-5" },
      { kind: "change", label: "o/r#15", href: "https://github.com/o/r/pull/15" },
    ]);
  });

  it("says why a link is missing: no worker, no PR yet, or no PR known to Klyro", async () => {
    const w = await world();
    w.setNext(() => trackView([ticket(2, "ready"), ticket(3, "working"), ticket(4, "held")]));
    w.setSessions([]);
    const ready = await relatedOf(w, "o/r#2");
    expect(ready.find((r) => r.kind === "worker-session")).toStrictEqual({ kind: "worker-session", label: "Worker session", missing: "no worker running" });
    expect(change(ready)).toStrictEqual({ kind: "change", label: "PR", missing: "no PR yet" });
    expect(change(await relatedOf(w, "o/r#3"))).toStrictEqual({ kind: "change", label: "PR", missing: "no PR yet" });
    expect(change(await relatedOf(w, "o/r#4"))).toStrictEqual({ kind: "change", label: "PR", missing: "no PR known to Klyro" });
  });

  it("links a done ticket to its last merged PR, and an open PR wins over it", async () => {
    const w = await world();
    await w.events.append(track, [{ type: "merged", ticket: "o/r#6", pr: "o/r#16", detail: "first" }]);
    await w.events.append(track, [{ type: "merged", ticket: "o/r#6", pr: "o/r#26", detail: "second" }]);
    expect(change(await relatedOf(w, "o/r#6"))?.href).toBe("https://github.com/o/r/pull/26");
    w.setOpenPulls([["o/r#6", "o/r#36"]]);
    expect(change(await relatedOf(w, "o/r#6"))?.href).toBe("https://github.com/o/r/pull/36");
  });

  it("still answers when the clerk's record cannot be read", async () => {
    const w = await world();
    w.failOpenPulls();
    expect(change(await relatedOf(w, "o/r#5"))).toStrictEqual({ kind: "change", label: "PR", missing: "no PR known to Klyro" });
    nowSchema.parse(await w.views.now());
  });

  it("still answers when the track's event log cannot be read", async () => {
    const w = await world();
    await w.events.append(track, [{ type: "merged", ticket: "o/r#6", pr: "o/r#16", detail: "merged" }]);
    expect(change(await relatedOf(w, "o/r#6"))?.href).toBe("https://github.com/o/r/pull/16");
    w.failEvents();
    expect(change(await relatedOf(w, "o/r#6"))).toStrictEqual({ kind: "change", label: "PR", missing: "no PR known to Klyro" });
  });

  it("allows only a Klyro route or an https URL as an href", () => {
    for (const bad of ["//evil.example", "/\\evil.example", "http://x", "javascript:alert(1)", "not a url"]) expect(safeHref(bad)).toBeUndefined();
    for (const good of ["/sessions?session=a", "https://github.com/o/r/pull/1"]) expect(safeHref(good)).toBe(good);
  });

  it("never turns a hostile PR ref or URL into a link", async () => {
    const w = await world();
    w.setNext(() => {
      const view = trackView([ticket(2, "ready", { url: "http://github.com/o/r/issues/2" }), ticket(5, "review"), ticket(6, "done")]);
      return { ...view, track: { ...view.track, url: "javascript:alert(1)" } };
    });
    w.setSessions([session("klyro-worker-o-r-5", "worker", "o/r#5", "running")]);
    w.setOpenPulls([["o/r#5", "javascript:alert(1)"]]);
    await w.events.append(track, [{ type: "merged", ticket: "o/r#6", pr: "https://evil.example/o/r/pull/1", detail: "hostile" }]);
    const hostile = { kind: "change", label: "PR", missing: "not a PR ref" };
    expect(change(await relatedOf(w, "o/r#5"))).toStrictEqual(hostile);
    expect(change(await relatedOf(w, "o/r#6"))).toStrictEqual(hostile);
    const two = await relatedOf(w, "o/r#2");
    expect(two.find((r) => r.kind === "track")).toStrictEqual({ kind: "track", label: "o/r#1", missing: "link is not https" });
    expect(two.find((r) => r.kind === "ticket")).toStrictEqual({ kind: "ticket", label: "o/r#2", missing: "link is not https" });
    const now = await w.views.now();
    const hrefs = now.tracks.flatMap((b) => Object.values(b.columns).flatMap((cards) => cards.flatMap((c) => (c.related ?? []).flatMap((r) => (r.href !== undefined ? [r.href] : [])))));
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) expect(href).toMatch(/^(https:\/\/github\.com\/|\/sessions\?session=)/);
  });
});

describe("Sessions: related links", () => {
  const track = parseTicketRef("o/r#1");
  const managerTrack = { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" };
  const workerRelated = [
    managerTrack,
    { kind: "ticket", label: "o/r#5", href: "https://github.com/o/r/issues/5" },
    { kind: "manager-session", label: "klyro-manager-o-r-1", href: "/sessions?session=klyro-manager-o-r-1" },
    { kind: "change", label: "o/r#15", href: "https://github.com/o/r/pull/15" },
  ];
  const noPull = { kind: "change", label: "PR", missing: "no PR known to Klyro" };

  function pair(w: Awaited<ReturnType<typeof world>>) {
    w.setSessions([session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), session("klyro-worker-o-r-5", "worker", "o/r#5", "running", "o/r#1")]);
    w.setOpenPulls([["o/r#5", "o/r#15"]]);
  }

  const relatedOf = (rows: readonly { name: string; related?: readonly unknown[] }[], name: string) => rows.find((r) => r.name === name)?.related;

  it("lists a worker's track, ticket, manager session and PR, and a manager's track", async () => {
    const w = await world();
    pair(w);
    const { rows } = await w.views.sessionRows();
    expect(relatedOf(rows, "klyro-worker-o-r-5")).toStrictEqual(workerRelated);
    expect(relatedOf(rows, "klyro-manager-o-r-1")).toStrictEqual([managerTrack]);
    sessionsSchema.parse({ sessions: rows });
  });

  it("puts the same links on the Now view's sessions", async () => {
    const w = await world();
    pair(w);
    const now = await w.views.now();
    expect(relatedOf(now.sessions, "klyro-worker-o-r-5")).toStrictEqual(workerRelated);
    expect(relatedOf(now.sessions, "klyro-manager-o-r-1")).toStrictEqual([managerTrack]);
    nowSchema.parse(now);
  });

  it("says why a link is missing, and gives a triage session none", async () => {
    const w = await world();
    w.setSessions([
      session("klyro-manager-o-r-1", "manager", "o/r#1", "exited"),
      session("klyro-worker-o-r-3", "worker", "o/r#3", "running"),
      session("klyro-triage", "triage", "friction", "running"),
    ]);
    const { rows } = await w.views.sessionRows();
    expect(relatedOf(rows, "klyro-worker-o-r-3")).toStrictEqual([
      { kind: "track", label: "Track", missing: "no track recorded" },
      { kind: "ticket", label: "o/r#3", href: "https://github.com/o/r/issues/3" },
      { kind: "manager-session", label: "Manager session", missing: "no manager running" },
      noPull,
    ]);
    expect(relatedOf(rows, "klyro-triage")).toStrictEqual([]);
  });

  it("finds the manager whatever the case of the worker's track", async () => {
    const w = await world();
    w.setSessions([session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), session("klyro-worker-o-r-5", "worker", "o/r#5", "running", "O/R#1")]);
    const { rows } = await w.views.sessionRows();
    const related = (relatedOf(rows, "klyro-worker-o-r-5") ?? []) as { kind: string }[];
    expect(related.find((r) => r.kind === "manager-session")).toStrictEqual({
      kind: "manager-session",
      label: "klyro-manager-o-r-1",
      href: "/sessions?session=klyro-manager-o-r-1",
    });
  });

  it("finds the manager when its ref is written as an issue link", async () => {
    const w = await world();
    w.setSessions([
      session("klyro-manager-o-r-1", "manager", "https://github.com/o/r/issues/1", "running"),
      session("klyro-worker-o-r-5", "worker", "o/r#5", "running", "o/r#1"),
    ]);
    const { rows } = await w.views.sessionRows();
    const related = (relatedOf(rows, "klyro-worker-o-r-5") ?? []) as { kind: string; href?: string }[];
    expect(related.find((r) => r.kind === "manager-session")?.href).toBe("/sessions?session=klyro-manager-o-r-1");
  });

  it("links a worker to its ticket's merged PR", async () => {
    const w = await world();
    await w.events.append(track, [{ type: "merged", ticket: "o/r#6", pr: "o/r#16", detail: "merged" }]);
    w.setSessions([session("klyro-worker-o-r-6", "worker", "o/r#6", "running", "o/r#1")]);
    const { rows } = await w.views.sessionRows();
    const related = (relatedOf(rows, "klyro-worker-o-r-6") ?? []) as { kind: string; href?: string }[];
    expect(related.find((r) => r.kind === "change")?.href).toBe("https://github.com/o/r/pull/16");
  });

  it("still lists sessions when the clerk's record and the event logs cannot be read", async () => {
    const w = await world();
    pair(w);
    w.failOpenPulls();
    w.failEvents();
    const answer = await w.views.sessionRows();
    expect(answer.rows.map((r) => r.name)).toEqual(["klyro-manager-o-r-1", "klyro-worker-o-r-5"]);
    expect(answer).not.toHaveProperty("error");
    const related = (relatedOf(answer.rows, "klyro-worker-o-r-5") ?? []) as { kind: string }[];
    expect(related.find((r) => r.kind === "change")).toStrictEqual(noPull);
  });

  it("never turns a hostile ref, track, PR or session name into a link", async () => {
    const w = await world();
    const name = "klyro-manager-o-r-1&x=//evil#a";
    w.setSessions([
      session("klyro-worker-evil", "worker", "javascript:alert(1)", "running", "https://evil.example/o/r/issues/1"),
      session("klyro-manager-evil", "manager", "javascript:alert(1)", "running"),
      session(name, "manager", "o/r#1", "running"),
      session("klyro-worker-o-r-5", "worker", "o/r#5", "running", "o/r#1"),
    ]);
    w.setOpenPulls([["o/r#5", "javascript:alert(1)"]]);
    const { rows } = await w.views.sessionRows();
    const evil = (relatedOf(rows, "klyro-worker-evil") ?? []) as { kind: string }[];
    expect(evil.find((r) => r.kind === "track")).toStrictEqual({ kind: "track", label: "Track", missing: "not a ticket ref" });
    expect(evil.find((r) => r.kind === "ticket")).toStrictEqual({ kind: "ticket", label: "Ticket", missing: "not a ticket ref" });
    expect(relatedOf(rows, "klyro-manager-evil")).toStrictEqual([{ kind: "track", label: "Track", missing: "not a ticket ref" }]);
    const five = (relatedOf(rows, "klyro-worker-o-r-5") ?? []) as { kind: string }[];
    expect(five.find((r) => r.kind === "change")).toStrictEqual({ kind: "change", label: "PR", missing: "not a PR ref" });
    expect(five.find((r) => r.kind === "manager-session")).toStrictEqual({
      kind: "manager-session",
      label: name,
      href: "/sessions?session=klyro-manager-o-r-1%26x%3D%2F%2Fevil%23a",
    });
    const hrefs = rows.flatMap((r) => (r.related ?? []).flatMap((l) => (l.href !== undefined ? [l.href] : [])));
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) expect(href).toMatch(/^(https:\/\/github\.com\/|\/sessions\?session=)/);
  });
});

describe("Needs you and Shipped: related links", () => {
  const TRACK = { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" } as const;
  const NO_WORKER = { kind: "worker-session", label: "Worker session", missing: "no worker running" } as const;
  const NO_PR = { kind: "change", label: "PR", missing: "no PR known to Klyro" } as const;
  const ticketLink = (n: number) => ({ kind: "ticket", label: `o/r#${n}`, href: `https://github.com/o/r/issues/${n}` });
  const WORKER_7 = [
    { kind: "worker-session", label: "klyro-worker-o-r-7", href: "/sessions?session=klyro-worker-o-r-7" },
    { kind: "track", label: "Track", missing: "no track recorded" },
    ticketLink(7),
    { kind: "manager-session", label: "Manager session", missing: "no manager running" },
    NO_PR,
  ];
  const postCardQuestions = async (w: Awaited<ReturnType<typeof world>>) => {
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.post(sampleDecision({ id: "merge-4", session: "clerk", kind: "approval", ticket: "o/r#4", pr: "o/r#9", askFirst: "merge", question: "Merge o/r#9 for o/r#4?" }));
  };

  it("links each decision to its track, ticket, worker session and PR, and one with no ticket to its track only", async () => {
    const w = await world();
    await w.store.post(sampleDecision({ id: "cache" }));
    await postCardQuestions(w);
    await w.store.post(sampleDecision({ id: "t", ticket: undefined, question: "Which track order?" }));
    const needs = (await w.views.now()).needsYou;
    const item = (text: string) => needs.find((n) => n.text === text);
    expect(item("Decision: Which cache should the CLI use?")?.related).toEqual([TRACK, ticketLink(2), NO_WORKER, NO_PR, { kind: "decision", label: "cache", href: "/inbox?id=cache" }]);
    expect(item("Decision: Merge o/r#9 for o/r#4?")?.related).toEqual([TRACK, ticketLink(4), NO_WORKER, { kind: "change", label: "o/r#9", href: "https://github.com/o/r/pull/9" }, { kind: "decision", label: "merge-4", href: "/inbox?id=merge-4" }]);
    expect(item("Decision: Which track order?")?.related).toEqual([TRACK, { kind: "decision", label: "t", href: "/inbox?id=t" }]);
  });

  it("gives a held or broken ticket the links of its card, a held one with its merge question last", async () => {
    const w = await world();
    await postCardQuestions(w);
    const now = await w.views.now();
    const card = (status: "held" | "review", ref: string) => now.tracks[0]?.columns[status].find((c) => c.ref === ref);
    expect(now.needsYou.find((n) => n.kind === "held")?.related).toEqual([...(card("held", "o/r#4")?.related ?? []), { kind: "decision", label: "merge-4", href: "/inbox?id=merge-4" }]);
    const broken = now.needsYou.find((n) => n.text === "o/r#5: two status labels");
    expect(broken?.related).toEqual(card("review", "o/r#5")?.related);
    expect(broken?.related).toEqual([TRACK, ticketLink(5), NO_WORKER, NO_PR]);
  });

  it("links a session item to the session and its own links, and the triage to nothing", async () => {
    const w = await world();
    const trust = (await w.views.now()).needsYou.find((n) => n.text === "klyro-worker-o-r-7 waits for you to trust its folder");
    expect(trust?.related).toEqual(WORKER_7);
    const activity = { state: "stalled" as const, since: w.clock.now() - 60_000, detail: "an account or billing problem", failure: { retries: 0, runAt: w.clock.now() - 60_000, ownerOnly: true } };
    w.setSessions([{ record: { name: "klyro-triage", role: "triage", ref: "friction", cwd: "/tmp", startedAt: new Date(0).toISOString() }, state: "running", activity }]);
    expect((await w.views.now()).needsYou.find((n) => n.text.startsWith("klyro-triage"))?.related).toEqual([]);
  });

  it("links a manager check to its track and manager, a board read error to its track, and setup checks to nothing", async () => {
    const w = await world();
    w.setSessions([]);
    w.setExtraChecks([{ name: "gh", status: "fail", detail: "gh is not signed in" }]);
    w.failMergeHolds();
    let needs = (await w.views.now()).needsYou;
    expect(needs.find((n) => n.text === "manager o/r#1: no manager is running")?.related).toEqual([TRACK, { kind: "manager-session", label: "Manager session", missing: "no manager running" }]);
    expect(needs.find((n) => n.text === "gh: gh is not signed in")?.related).toEqual([]);
    expect(needs.find((n) => n.text.startsWith("The clerk's record (clerk.json) could not be read"))?.related).toEqual([]);
    w.setNext(() => {
      throw new Error("GitHub is down");
    });
    needs = (await w.views.now({ refresh: true })).needsYou;
    expect(needs.find((n) => n.text.startsWith("o/r#1 could not be read: "))?.related).toEqual([TRACK]);
  });

  it("still answers when clerk.json's open PRs and the event logs cannot be read", async () => {
    const w = await world();
    await postCardQuestions(w);
    w.setOpenPulls([["o/r#4", "o/r#9"]]);
    const read = (await w.views.now()).needsYou.find((n) => n.kind === "held")?.related?.find((l) => l.kind === "change");
    expect(read).toEqual({ kind: "change", label: "o/r#9", href: "https://github.com/o/r/pull/9" });
    w.failOpenPulls();
    w.failEvents();
    const now = await w.views.now();
    expect(now.needsYou.find((n) => n.kind === "held")?.related?.find((l) => l.kind === "change")).toEqual(NO_PR);
    expect(() => nowSchema.parse(now)).not.toThrow();
  });

  it("never turns a hostile ref, session name or PR into a link that leaves Klyro or GitHub", async () => {
    const w = await world();
    const name = "klyro-manager-o-r-1&x=//evil#a";
    const since = w.clock.now() - 20 * 60_000;
    w.setSessions([session(name, "manager", "o/r#1", "running"), session("klyro-worker-o-r-7", "worker", "o/r#7", "needs-trust")]);
    const stall: StallEntry = { cause: "unclassified", ownerOnly: false, track: "o/r#1", session: name, role: "manager", since, fixes: 0, health: { at: since } };
    w.setStalls(() => [stall]);
    const text = "o/r#10: o/r#2 waits in review with no approval on aaaaaaa (review required)";
    w.setEscalations([{ track: "javascript:alert(1)", ticket: "https://evil.example/o/r/issues/2", session: "clerk", state: "review-stuck", since: 0, at: w.clock.now(), text }]);
    w.setOpenPulls([["o/r#5", "javascript:alert(1)"]]);
    const needs = (await w.views.now()).needsYou;
    expect(needs.find((n) => n.text.startsWith(text))?.related).toEqual([
      { kind: "track", label: "Track", missing: "not a ticket ref" },
      { kind: "ticket", label: "Ticket", missing: "not a ticket ref" },
      NO_WORKER,
      { kind: "change", label: "o/r#10", href: "https://github.com/o/r/pull/10" },
    ]);
    expect(needs.find((n) => n.text.includes("stalled 20 min"))?.related?.[0]).toEqual({
      kind: "manager-session",
      label: name,
      href: "/sessions?session=klyro-manager-o-r-1%26x%3D%2F%2Fevil%23a",
    });
    expect(needs.find((n) => n.text === "o/r#5: two status labels")?.related?.find((l) => l.kind === "change")).toEqual({ kind: "change", label: "PR", missing: "not a PR ref" });
    const hrefs = needs.flatMap((n) => (n.related ?? []).flatMap((l) => (l.href !== undefined ? [l.href] : [])));
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) expect(href).toMatch(/^(https:\/\/github\.com\/|\/sessions\?session=)/);
  });

  it("links each merge to its track, issue and PR, or says which is missing", async () => {
    const w = await world();
    await w.events.append(parseTicketRef("o/r#1"), [
      { type: "merged", ticket: "o/r#6", pr: "o/r#16", detail: "o/r#16 merged; o/r#6 is done" },
      { type: "merged", detail: "a merge with no refs" },
    ]);
    const shipped = await w.views.shipped();
    const items = shipped.days.flatMap((d) => d.items);
    expect(items.find((i) => i.ticket === "o/r#6")?.related).toEqual([TRACK, ticketLink(6), { kind: "change", label: "o/r#16", href: "https://github.com/o/r/pull/16" }]);
    expect(items.find((i) => i.detail === "a merge with no refs")?.related).toEqual([
      TRACK,
      { kind: "ticket", label: "Ticket", missing: "no ticket recorded" },
      { kind: "change", label: "PR", missing: "no PR recorded" },
    ]);
    expect(() => shippedSchema.parse(shipped)).not.toThrow();
  });

  it("never turns a hostile ticket or PR in a merged event into a link", async () => {
    const w = await world();
    await w.events.append(parseTicketRef("o/r#1"), [{ type: "merged", ticket: "javascript:alert(1)", pr: "https://evil.example/o/r/pull/1", detail: "x" }]);
    const shipped = await w.views.shipped();
    const item = shipped.days[0]?.items[0];
    expect(item?.related).toEqual([TRACK, { kind: "ticket", label: "Ticket", missing: "not a ticket ref" }, { kind: "change", label: "PR", missing: "not a PR ref" }]);
    expect(item?.ticket).toBe("javascript:alert(1)");
    expect(item?.pr).toBe("https://evil.example/o/r/pull/1");
    const hrefs = shipped.days.flatMap((d) => d.items.flatMap((i) => (i.related ?? []).flatMap((l) => (l.href !== undefined ? [l.href] : []))));
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) expect(href).toMatch(/^https:\/\/github\.com\//);
  });
});

describe("Now view: a review-stuck PR", () => {
  const STUCK = "o/r#10: o/r#2 waits in review with no approval on aaaaaaa (changes requested)";
  const HEAD = "b".repeat(40);
  const PR216: ReviewFinding = { id: "1ui30uea9qbz1", severity: "low", title: "Repeated githubParts calls in one expression", file: "src/commands/checks.ts", line: 138, contested: true };
  const BEE = { login: "klyro-worker-bee", bot: true, commit: "a".repeat(40) };

  /** A detail with the given fields; a field given as undefined is left out. */
  function detail(extra: { [K in keyof ReviewDetail]?: ReviewDetail[K] | undefined } = {}): ReviewDetail {
    const merged: Record<string, unknown> = { title: "Fix the cache", headSha: HEAD, reviewDecision: "CHANGES_REQUESTED", requester: BEE, findings: [PR216], panelFound: true, rounds: 6, openThreads: 1, ...extra };
    for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
    return merged as unknown as ReviewDetail;
  }

  async function stuckWorld(read: (pr: ChangeRef) => Promise<ReviewDetail>) {
    let calls = 0;
    const w = await world({
      reviewDetail: (pr) => {
        calls += 1;
        return read(pr);
      },
    });
    w.setEscalations([{ track: "o/r#1", ticket: "o/r#2", session: "clerk", state: "review-stuck", since: 0, at: w.clock.now() - 25 * 60_000, text: STUCK }]);
    const item = async (options: { refresh?: boolean } = {}) => (await w.views.now(options)).needsYou.find((n) => n.link === "https://github.com/o/r/pull/10");
    return { w, item, calls: () => calls };
  }

  it("names the titles, the requester, the open finding and the rounds, with the worker's buttons", async () => {
    const { w, item } = await stuckWorld(async () => detail());
    w.setSessions([session("klyro-worker-o-r-2", "worker", "o/r#2", "running")]);
    const now = await w.views.now();
    const found = now.needsYou.find((n) => n.link === "https://github.com/o/r/pull/10");
    expect(found?.text).toBe(
      'Ticket 2 (r#2): PR r#10 "Fix the cache", raised 25 min ago. AI review (klyro-worker-bee) requests changes since aaaaaaa (older head). Open finding 1ui30uea9qbz1 (low, contested and upheld): Repeated githubParts calls in one expression, src/commands/checks.ts:138. 6 review rounds. Open the PR to accept a finding, or the worker\'s terminal to tell it what to change.',
    );
    expect(found?.parts).toEqual({
      before: "Ticket 2 (r#2): PR ",
      ref: "r#10",
      after: ' "Fix the cache", raised 25 min ago.',
      reason: [
        "AI review (klyro-worker-bee) requests changes since aaaaaaa (older head).",
        "Open finding 1ui30uea9qbz1 (low, contested and upheld): Repeated githubParts calls in one expression, src/commands/checks.ts:138.",
        "6 review rounds.",
        "Open the PR to accept a finding, or the worker's terminal to tell it what to change.",
      ],
    });
    expect(found?.text).toBe(joined(found!.parts!));
    expect(() => nowSchema.parse(now)).not.toThrow();
    expect(found?.actions?.map((a) => a.id)).toEqual(["open-terminal", "peek"]);
    expect(found?.link).toBe("https://github.com/o/r/pull/10");
  });

  it.each([
    [{ requester: undefined, reviewDecision: null, findings: undefined, panelFound: false, openThreads: 3 }, "No review requests changes; GitHub's review decision is none. 3 open review threads, see the PR."],
    [{ requester: { login: "alice", bot: false, commit: HEAD }, findings: undefined, panelFound: false }, "alice requests changes since bbbbbbb."],
    [{ findings: undefined, panelFound: false }, "klyro-worker-bee (bot) requests changes since"],
    [{ requester: { ...BEE, commit: null } }, "requests changes on an older head."],
    [{ findings: [] }, "The last review panel lists no open finding."],
    [{ rounds: 1 }, "1 review round."],
  ])("says %j as %s", async (extra, text) => {
    const { item } = await stuckWorld(async () => detail(extra));
    expect((await item())?.text).toContain(text);
  });

  it("names five open findings and counts the rest", async () => {
    const findings = Array.from({ length: 7 }, (_, i): ReviewFinding => ({ ...PR216, id: `f${i}`, contested: false }));
    const { item } = await stuckWorld(async () => detail({ findings }));
    const text = (await item())?.text ?? "";
    expect(text.match(/Open finding /g)).toHaveLength(5);
    expect(text).toContain("Open finding f4 (low): ");
    expect(text).not.toContain("Open finding f5");
    expect(text).toContain("And 2 more open findings.");
  });

  it("says when the review could not be read", async () => {
    const { w } = await stuckWorld(async () => {
      throw new Error("GraphQL limit");
    });
    const now = await w.views.now();
    const found = now.needsYou.find((n) => n.link === "https://github.com/o/r/pull/10");
    expect(found?.text).toBe(
      "Ticket 2 (r#2): PR r#10, raised 25 min ago. The PR's review could not be read (GraphQL limit). Open the PR to accept a finding, or tell the track's manager what the worker should do.",
    );
    expect(found?.parts).toEqual({
      before: "Ticket 2 (r#2): PR ",
      ref: "r#10",
      after: ", raised 25 min ago.",
      reason: ["The PR's review could not be read (GraphQL limit).", "Open the PR to accept a finding, or tell the track's manager what the worker should do."],
    });
    expect(found?.text).toBe(joined(found!.parts!));
    expect(() => nowSchema.parse(now)).not.toThrow();
    expect(found).not.toHaveProperty("actions");
  });

  it("escapes a control or bidi character in the read's error", async () => {
    const { item } = await stuckWorld(async () => {
      throw new Error("bad \u001b[2J \u202e text");
    });
    const text = (await item())?.text ?? "";
    expect(text).toContain("could not be read (bad \\u001b[2J \\u202e text)");
    expect(text).not.toMatch(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/);
  });

  it("escapes a control or bidi character in a read error that is not an Error", async () => {
    const { item } = await stuckWorld(async () => {
      throw `ring\u0007 \u2066isolate\u2069 done`;
    });
    const text = (await item())?.text ?? "";
    expect(text).toContain("could not be read (ring\\u0007 \\u2066isolate\\u2069 done)");
    expect(text).not.toMatch(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/);
  });

  it("reads the stuck PRs' reviews at once, and keeps the escalations' order", async () => {
    const started: string[] = [];
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const w = await world({
      reviewDetail: async (pr) => {
        started.push(formatChangeRef(pr));
        if (started.length === 2) release();
        await held;
        return detail({ title: `PR ${formatChangeRef(pr)}` });
      },
    });
    const at = w.clock.now() - 25 * 60_000;
    w.setEscalations([
      { track: "o/r#1", ticket: "o/r#2", session: "clerk", state: "review-stuck", since: 0, at, text: STUCK },
      { track: "o/r#1", ticket: "o/r#3", session: "clerk", state: "review-stuck", since: 0, at, text: "o/r#11: o/r#3 waits in review with no approval on aaaaaaa (changes requested)" },
    ]);
    // Read one after another, the first read would wait forever for the second to start.
    const needs = (await w.views.now()).needsYou.filter((n) => n.link?.startsWith("https://github.com/o/r/pull/") === true);
    expect(started).toEqual(["o/r#10", "o/r#11"]);
    expect(needs.map((n) => n.link)).toEqual(["https://github.com/o/r/pull/10", "https://github.com/o/r/pull/11"]);
  });

  it("escapes and caps every text from GitHub", async () => {
    const hostile = `<b>bold</b>\u001b[2J\u202e${"x".repeat(5000)}`;
    const { w, item } = await stuckWorld(async () =>
      detail({ title: hostile, requester: { login: "a b", bot: false, commit: HEAD }, findings: [{ ...PR216, title: hostile, file: hostile, severity: "CRITICAL!" }] }),
    );
    w.setNext(() => trackView([ticket(2, "review", { title: hostile })]));
    const text = (await item())?.text ?? "";
    expect(text).toContain("(unrated");
    expect(text).toContain("a reviewer requests changes");
    expect(text).not.toMatch(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/);
    expect(text.length).toBeLessThan(1500);
    const { item: botItem } = await stuckWorld(async () => detail({ requester: { login: "x y", bot: true, commit: HEAD }, panelFound: false, findings: undefined }));
    expect((await botItem())?.text).toContain("a reviewer (bot) requests changes since");
  });

  it("reads a PR once per TRACK_TTL_MS, again on refresh, and again after a failure", async () => {
    const ok = await stuckWorld(async () => detail());
    await ok.item();
    ok.w.clock.advance(TRACK_TTL_MS - 1);
    await ok.item();
    expect(ok.calls()).toBe(1);
    await ok.item({ refresh: true });
    expect(ok.calls()).toBe(2);
    await Promise.all([ok.w.views.now({ refresh: true }), ok.w.views.now()]);
    expect(ok.calls()).toBe(3);

    let fail = true;
    const flaky = await stuckWorld(async () => {
      if (fail) throw new Error("down");
      return detail();
    });
    expect((await flaky.item())?.text).toContain("could not be read (down)");
    fail = false;
    expect((await flaky.item())?.text).toContain("AI review (klyro-worker-bee)");
    expect(flaky.calls()).toBe(2);

    const shared = await stuckWorld(async () => detail());
    await Promise.all([shared.w.views.now(), shared.w.views.now()]);
    expect(shared.calls()).toBe(1);
  });

  it("shares a read in flight, keeps a success, drops a failure, and drops a read past its TTL", async () => {
    const clock = new FakeClock();
    const cache = new ReviewCache(clock);
    const pr = parseChangeRef("o/r#10");
    let calls = 0;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const read = async () => {
      calls += 1;
      await held;
      return detail();
    };
    // Both ask while the first read is still held open.
    const first = cache.get(pr, read);
    const second = cache.get(pr, read);
    expect(calls).toBe(1);
    release();
    expect(await second).toBe(await first);
    expect(await cache.get(pr, read)).toBe(await first);
    expect(calls).toBe(1);
    await cache.get(pr, read, true);
    expect(calls).toBe(2);

    const failing = parseChangeRef("o/r#12");
    await expect(cache.get(failing, async () => Promise.reject(new Error("down")))).rejects.toThrow("down");
    expect(cache.size).toBe(1);

    clock.advance(TRACK_TTL_MS);
    await cache.get(parseChangeRef("o/r#11"), read);
    expect(cache.size).toBe(1);
    await cache.get(pr, read);
    expect(calls).toBe(4);
  });

  it.each([
    ["has no ticket", {}],
    ["names a ticket that does not parse", { ticket: "nonsense" }],
  ])("keeps today's text when the escalation %s", async (_case, ticket) => {
    const { w, calls } = await stuckWorld(async () => detail());
    const text = "o/r#10: o/r#2 waits in review with no approval on aaaaaaa (x)";
    w.setSessions([session("klyro-worker-o-r-2", "worker", "o/r#2", "running")]);
    w.setEscalations([{ track: "o/r#1", ...ticket, session: "clerk", state: "review-stuck", since: 0, at: w.clock.now() - 25 * 60_000, text }]);
    const found = (await w.views.now()).needsYou.find((n) => n.text.startsWith(text));
    expect(found).toEqual(
      expect.objectContaining({ kind: "ticket", text: `${text} (raised 25 min ago). Read the PR's review, then tell the track's manager what the worker should do.`, link: "https://github.com/o/r/pull/10" }),
    );
    expect(found).not.toHaveProperty("actions");
    expect(found).not.toHaveProperty("parts");
    expect(calls()).toBe(0);
  });

  it("shows a failed merge question's reason from its own field, not from the stored text", async () => {
    const w = await world();
    const text = failedQuestionText("o/r#10", "o/r#2", "an older wording: with a colon");
    w.setEscalations([{ track: "o/r#1", ticket: "o/r#2", session: "clerk", state: "merge-question-failed", since: 0, at: w.clock.now() - 25 * 60_000, text, reason: "inbox full: try later" }]);
    const now = await w.views.now();
    const found = now.needsYou.find((n) => n.link === "https://github.com/o/r/pull/10");
    expect(found?.text).toBe(
      "Ticket 2 (r#2): PR r#10, raised 25 min ago. The merge question for o/r#2 could not be posted to the inbox (inbox full: try later). Klyro asks again on each clerk run; tell the track's manager if it keeps failing.",
    );
    expect(found?.parts).toEqual({
      before: "Ticket 2 (r#2): PR ",
      ref: "r#10",
      after: ", raised 25 min ago.",
      reason: ["The merge question for o/r#2 could not be posted to the inbox (inbox full: try later).", "Klyro asks again on each clerk run; tell the track's manager if it keeps failing."],
    });
    expect(found?.text).toBe(joined(found!.parts!));
    expect(() => nowSchema.parse(now)).not.toThrow();
  });

  it("keeps today's text for a failed merge question an older clerk stored without a reason", async () => {
    const w = await world();
    const text = failedQuestionText("o/r#10", "o/r#2", "x");
    w.setSessions([session("klyro-worker-o-r-2", "worker", "o/r#2", "running")]);
    w.setEscalations([{ track: "o/r#1", ticket: "o/r#2", session: "clerk", state: "merge-question-failed", since: 0, at: w.clock.now() - 25 * 60_000, text }]);
    const found = (await w.views.now()).needsYou.find((n) => n.link === "https://github.com/o/r/pull/10");
    expect(found).toEqual(
      expect.objectContaining({
        kind: "ticket",
        text: `${text} (raised 25 min ago). Klyro asks again on each clerk run; tell the track's manager if it keeps failing.`,
        link: "https://github.com/o/r/pull/10",
      }),
    );
    expect(found).not.toHaveProperty("actions");
    expect(found).not.toHaveProperty("parts");
  });
});

describe("Decisions: related links", () => {
  const TRACK = { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" } as const;
  const NO_PR = { kind: "change", label: "PR", missing: "no PR named" } as const;

  it("encodes a crafted decision id so it stays one query value on the Decisions page", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['a"b<c>', "/inbox?id=a%22b%3Cc%3E"],
      ["javascript:alert(1)", "/inbox?id=javascript%3Aalert(1)"],
      ["//evil.example/x", "/inbox?id=%2F%2Fevil.example%2Fx"],
      ["../../etc", "/inbox?id=..%2F..%2Fetc"],
      ["a\nb", "/inbox?id=a%0Ab"],
      ["x?y#z&w", "/inbox?id=x%3Fy%23z%26w"],
    ];
    for (const [id, href] of cases) {
      const entry = decisionLink(id);
      expect(entry).toEqual({ kind: "decision", label: id, href: "/inbox?id=" + encodeURIComponent(id) });
      expect(entry.href).toBe(href);
      expect(entry.href).toMatch(/^\/inbox\?id=[^/?#&\s]*$/);
      expect(safeHref(href)).toBe(href);
    }
  });

  it("links a decision to its track, ticket and PR, or says why each is missing", () => {
    expect(decisionRelated({ track: "o/r#1", ticket: "o/r#2" })).toEqual([TRACK, { kind: "ticket", label: "o/r#2", href: "https://github.com/o/r/issues/2" }, NO_PR]);
    expect(decisionRelated({ track: "o/r#1", ticket: "o/r#4", pr: "o/r#9" })).toEqual([
      TRACK,
      { kind: "ticket", label: "o/r#4", href: "https://github.com/o/r/issues/4" },
      { kind: "change", label: "o/r#9", href: "https://github.com/o/r/pull/9" },
    ]);
    expect(decisionRelated({ track: "o/r#1" })).toEqual([TRACK, { kind: "ticket", label: "Ticket", missing: "no ticket named" }, NO_PR]);
  });

  it("never turns a hostile track, ticket or PR into a link", () => {
    const related = decisionRelated({ track: "javascript:alert(1)", ticket: "https://evil.example/o/r/issues/2", pr: "https://evil.example/o/r/pull/1" });
    expect(related).toEqual([
      { kind: "track", label: "Track", missing: "not a ticket ref" },
      { kind: "ticket", label: "Ticket", missing: "not a ticket ref" },
      { kind: "change", label: "PR", missing: "not a PR ref" },
    ]);
    for (const entry of related) expect(entry.href).toBeUndefined();
  });

  it("links every Needs-you item only to GitHub, a session or a decision, and the answer still parses", async () => {
    const w = await world();
    await w.store.post(sampleDecision({ id: "cache" }));
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.post(sampleDecision({ id: "merge-4", session: "clerk", kind: "approval", ticket: "o/r#4", pr: "o/r#9", askFirst: "merge", question: "Merge o/r#9 for o/r#4?" }));
    const now = await w.views.now();
    const hrefs = now.needsYou.flatMap((n) => (n.related ?? []).flatMap((l) => (l.href !== undefined ? [l.href] : [])));
    expect(hrefs).toContain("/inbox?id=cache");
    expect(hrefs).toContain("/inbox?id=merge-4");
    for (const href of hrefs) expect(href).toMatch(/^(https:\/\/github\.com\/|\/sessions\?session=|\/inbox\?id=)/);
    nowSchema.parse(now);
  });

  it("starts no link of any view with an address that has moved", async () => {
    const w = await world();
    w.setExtraChecks([{ name: "gh", status: "fail", detail: "gh is not signed in" }]);
    await w.store.post(sampleDecision({ id: "cache" }));
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
    await w.store.post(sampleDecision({ id: "merge-4", session: "clerk", kind: "approval", ticket: "o/r#4", pr: "o/r#9", askFirst: "merge", question: "Merge o/r#9 for o/r#4?" }));
    w.setSessions([session("klyro-worker-o-r-5", "worker", "o/r#5", "running")]);
    await w.events.append(parseTicketRef("o/r#1"), [{ type: "merged", ticket: "o/r#6", pr: "o/r#16", detail: "o/r#16 merged; o/r#6 is done" }]);
    const decisions = withDecisionRelated((await w.store.list()).map((decision) => ({ decision })));
    const improve = [findingRelated("N-aaaaaa", { track: "o/r#3", issue: "o/r#9" })];
    const found: string[] = [];
    const collect = (value: unknown): void => {
      if (typeof value !== "object" || value === null) return;
      for (const [key, inner] of Object.entries(value)) {
        if ((key === "link" || key === "href") && typeof inner === "string") found.push(inner);
        else collect(inner);
      }
    };
    for (const view of [await w.views.now(), await w.views.sessionRows(), await w.views.shipped(), decisions, improve]) {
      const before = found.length;
      collect(view);
      expect(found.length).toBeGreaterThan(before);
    }
    for (const href of ["/inbox?id=cache", "/system?tab=health", "/system?tab=improve&finding=N-aaaaaa"]) expect(found).toContain(href);
    for (const href of found) expect(movedPage(href.split(/[?#]/, 1)[0] ?? "", ""), href).toBeUndefined();
  });
});

describe("Now view: the API document's NeedParts", () => {
  it("describes parts as its own closed schema, every field required", () => {
    const doc = buildOpenApi() as { components: { schemas: Record<string, { required?: string[]; additionalProperties?: unknown; properties?: Record<string, unknown> }> } };
    const parts = doc.components.schemas.NeedParts;
    expect(parts?.required).toEqual(["before", "ref", "after", "reason"]);
    expect(parts?.additionalProperties).toBe(false);
    expect(doc.components.schemas.NeedItem?.properties?.parts).toEqual({ $ref: "#/components/schemas/NeedParts" });
  });
});

describe("Findings: related links", () => {
  const own = { kind: "finding", label: "N-aaaaaa", href: "/system?tab=improve&finding=N-aaaaaa" };

  it("encodes a crafted finding id so it cannot change the route", () => {
    const cases: [string, string][] = [
      ['a"b<c>', "/system?tab=improve&finding=a%22b%3Cc%3E"],
      ["javascript:alert(1)", "/system?tab=improve&finding=javascript%3Aalert(1)"],
      ["//evil.example/x", "/system?tab=improve&finding=%2F%2Fevil.example%2Fx"],
      ["../../etc", "/system?tab=improve&finding=..%2F..%2Fetc"],
      ["a\nb", "/system?tab=improve&finding=a%0Ab"],
      ["x?y#z&w", "/system?tab=improve&finding=x%3Fy%23z%26w"],
    ];
    for (const [id, href] of cases) {
      expect(findingLink(id)).toEqual({ kind: "finding", label: id, href: "/system?tab=improve&finding=" + encodeURIComponent(id) });
      expect(findingLink(id).href).toBe(href);
      expect(href).toMatch(/^\/system\?tab=improve&finding=[^/?#&\s]*$/);
      expect(safeHref(href)).toBe(href);
    }
  });

  it("links a finding to its row, and an unfinished promotion to its track and issue, or says why not", () => {
    expect(findingRelated("N-aaaaaa", undefined)).toEqual([own, { kind: "ticket", label: "Ticket", missing: "not promoted" }]);
    expect(findingRelated("N-aaaaaa", { track: "o/r#3", issue: "o/r#9" })).toEqual([
      own,
      { kind: "track", label: "o/r#3", href: "https://github.com/o/r/issues/3" },
      { kind: "ticket", label: "o/r#9", href: "https://github.com/o/r/issues/9" },
    ]);
    expect(findingRelated("N-aaaaaa", { track: "o/r#1" })).toEqual([
      own,
      { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
      { kind: "ticket", label: "Ticket", missing: "promoted; no issue made yet" },
    ]);
    expect(findingRelated("N-aaaaaa", { track: "o/r#1", issue: "https://github.com/o/r/issues/9" })[2]).toEqual({
      kind: "ticket",
      label: "o/r#9",
      href: "https://github.com/o/r/issues/9",
    });
  });

  it("never turns a hostile track or issue into a link", () => {
    for (const promotion of [
      { track: "javascript:alert(1)", issue: "https://evil.example/o/r/issues/2" },
      { track: "/Users/someone/.local/state/klyro/tracks.json#1", issue: "../../etc#1" },
    ]) {
      const related = findingRelated("N-aaaaaa", promotion);
      expect(related).toEqual([own, { kind: "track", label: "Track", missing: "not a ticket ref" }, { kind: "ticket", label: "Ticket", missing: "not a ticket ref" }]);
      const text = JSON.stringify(related);
      for (const bad of ["javascript:", "evil.example", "/Users/", "../"]) expect(text).not.toContain(bad);
    }
  });
});

describe("Now view: CI run links", () => {
  const RUN = { kind: "ci-run", label: "CI run", href: "https://github.com/o/r/actions/runs/7" };
  const allRelated = (now: Awaited<ReturnType<WebViews["now"]>>) => [
    ...now.tracks.flatMap((t) => Object.values(t.columns).flatMap((cards) => cards.flatMap((c) => c.related ?? []))),
    ...now.needsYou.flatMap((n) => n.related ?? []),
  ];

  it("links a ticket card to its failed CI run, last, and only the ticket that has one", async () => {
    const w = await world();
    w.setSessions([session("klyro-worker-o-r-5", "worker", "o/r#5", "running")]);
    w.setOpenPulls([["o/r#5", "o/r#15"]]);
    w.setCiRuns([["o/r#5", "https://github.com/o/r/actions/runs/7"]]);
    const now = await w.views.now();
    const card = now.tracks[0]?.columns.review.find((c) => c.ref === "o/r#5");
    expect(card?.related).toEqual([
      { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
      { kind: "ticket", label: "o/r#5", href: "https://github.com/o/r/issues/5" },
      { kind: "worker-session", label: "klyro-worker-o-r-5", href: "/sessions?session=klyro-worker-o-r-5" },
      { kind: "change", label: "o/r#15", href: "https://github.com/o/r/pull/15" },
      RUN,
    ]);
    const other = now.tracks[0]?.columns.ready.find((c) => c.ref === "o/r#2");
    expect(other).toBeDefined();
    expect(other?.related?.some((r) => r.kind === "ci-run")).toBe(false);
    expect(() => nowSchema.parse(now)).not.toThrow();
  });

  it("links a ticket's Needs-you items to its failed CI run", async () => {
    const w = await world();
    await w.store.post(sampleDecision({ id: "cache" }));
    w.setCiRuns([
      ["o/r#2", "https://github.com/o/r/actions/runs/7"],
      ["o/r#5", "https://github.com/o/r/actions/runs/8"],
    ]);
    const now = await w.views.now();
    expect(now.needsYou.find((n) => n.text === "Decision: Which cache should the CLI use?")?.related).toEqual([
      { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
      { kind: "ticket", label: "o/r#2", href: "https://github.com/o/r/issues/2" },
      { kind: "worker-session", label: "Worker session", missing: "no worker running" },
      { kind: "change", label: "PR", missing: "no PR known to Klyro" },
      RUN,
      { kind: "decision", label: "cache", href: "/inbox?id=cache" },
    ]);
    expect(now.needsYou.find((n) => n.text === "o/r#5: two status labels")?.related?.at(-1)).toEqual({ kind: "ci-run", label: "CI run", href: "https://github.com/o/r/actions/runs/8" });
  });

  it("answers with no CI run link when the runs cannot be read", async () => {
    const w = await world();
    w.setOpenPulls([["o/r#5", "o/r#15"]]);
    w.failCiRuns();
    const now = await w.views.now();
    expect(allRelated(now).some((r) => r.kind === "ci-run")).toBe(false);
    expect(() => nowSchema.parse(now)).not.toThrow();
  });

  it("links the run of a PR in another repository than its ticket", async () => {
    const w = await world();
    w.setCiRuns([["o/r#5", "https://github.com/o/other/actions/runs/7"]]);
    const now = await w.views.now();
    const card = now.tracks[0]?.columns.review.find((c) => c.ref === "o/r#5");
    expect(card?.related?.at(-1)).toEqual({ kind: "ci-run", label: "CI run", href: "https://github.com/o/other/actions/runs/7" });
  });

  it("never turns a value that is not a github.com https URL into a link", async () => {
    for (const value of ["/Users/someone/.local/state/klyro/ci-runs.json", "javascript:alert(1)", "https://github.com.evil.example/o/r/actions/runs/7", "//evil.example/x", "https://github.com/../r/actions/runs/7", "https://github.com/o/./actions/runs/7"]) {
      const w = await world();
      w.setCiRuns([["o/r#5", value]]);
      const now = await w.views.now();
      const card = now.tracks[0]?.columns.review.find((c) => c.ref === "o/r#5");
      expect(card?.related?.at(-1), value).toEqual({ kind: "ci-run", label: "CI run", missing: "not a GitHub Actions run" });
      const text = JSON.stringify(now);
      for (const bad of ["/Users/", "javascript:", "evil.example"]) expect(text, value).not.toContain(bad);
    }
  });
});

describe("the Sessions page's titles and worker count", () => {
  /** A read cache that holds `value` for the track o/r#1, and what it was asked for. */
  function cacheOf(value: unknown) {
    const asked: string[] = [];
    const cache = {
      peek: async (key: string) => {
        asked.push(key);
        if (value instanceof Error) throw value;
        return key === trackKey(parseTicketRef("o/r#1")) ? value : undefined;
      },
    } as Pick<ReadCache, "peek">;
    return { cache, asked };
  }
  const kept = (...tickets: Ticket[]) => trackToJson(trackView(tickets).track);
  const five = (track?: string) => session("w5", "worker", "O/R#5", "running", track);
  const titles = (rows: readonly { name: string; title?: string }[]) => Object.fromEntries(rows.map((r) => [r.name, r.title]));

  it("gives a worker its ticket's title from the kept board, with no read of its own", async () => {
    const w = await world();
    await w.views.now();
    expect(w.reads()).toBe(1);
    w.setSessions([five("O/R#1")]);
    const { rows } = await w.views.sessionRows();
    expect(titles(rows)).toEqual({ w5: "Ticket 5" });
    expect(w.reads()).toBe(1);
    sessionsSchema.parse({ sessions: rows });
  });

  it("takes it from the read cache after a start, and where the board lacks the ticket, reading a track once", async () => {
    const { cache, asked } = cacheOf(kept(ticket(5, "working", { title: "From the cache" }), ticket(8, "working")));
    const w = await world({ cache });
    w.setSessions([five("o/r#1"), session("w8", "worker", "o/r#8", "running", "o/r#1")]);
    expect(titles((await w.views.sessionRows()).rows)).toEqual({ w5: "From the cache", w8: "Ticket 8" });
    expect(asked).toHaveLength(1);
    expect(w.reads()).toBe(0);
    await w.views.now();
    expect(titles((await w.views.sessionRows()).rows)).toEqual({ w5: "Ticket 5", w8: "Ticket 8" });
    expect(w.reads()).toBe(1);
  });

  const untitled = (title: unknown) => ({ ...kept(), tickets: [{ ...kept(ticket(5, "working")).tickets[0], title }] });
  it.each([
    ["nothing is kept", undefined],
    ["the track does not hold the ticket", kept(ticket(9, "working"))],
    ["the title is no text", untitled(5)],
    ["the title is empty", untitled("")],
    ["the title is blank", untitled("  ")],
    ["the kept track is no track", { tickets: [null] }],
    ["its tickets are no list", { tickets: 5 }],
    ["the cache cannot be read", new Error("EACCES")],
  ])("leaves the title out when %s", async (_, value) => {
    const w = await world({ cache: cacheOf(value).cache });
    w.setSessions([five("o/r#1")]);
    const answer = await w.views.sessionRows();
    expect(answer.rows).toHaveLength(1);
    expect(answer.rows[0]).not.toHaveProperty("title");
    expect(answer).not.toHaveProperty("error");
    expect(w.reads()).toBe(0);
  });

  it("still answers for a worker on a Linear track, whose tickets the GitHub cache does not hold", async () => {
    const w = await world({ cache: cacheOf(kept(ticket(5, "working"))).cache });
    w.setSessions([session("w12", "worker", "linear:acme:o/r:APP-12", "running", "linear:acme:o/r:APP-1"), five("o/r#1")]);
    expect(titles((await w.views.sessionRows()).rows)).toEqual({ w12: undefined, w5: "Ticket 5" });
  });

  it("loses only the title of a kept ticket that does not parse", async () => {
    const good = kept(ticket(5, "working"));
    const w = await world({ cache: cacheOf({ ...good, tickets: [null, { ref: { owner: "o" }, title: "No ref" }, { ref: 5, title: "x" }, ...good.tickets] }).cache });
    w.setSessions([five("o/r#1")]);
    expect(titles((await w.views.sessionRows()).rows)).toEqual({ w5: "Ticket 5" });
  });

  it("gives no title to a worker with no track, a manager or the triage, and none on Now", async () => {
    const { cache } = cacheOf(kept(ticket(1, "working"), ticket(5, "working")));
    const w = await world({ cache });
    w.setSessions([five(), session("m", "manager", "o/r#1", "running"), session("t", "triage", "friction", "running")]);
    for (const row of (await w.views.sessionRows()).rows) expect(row).not.toHaveProperty("title");
    w.setSessions([five("o/r#1")]);
    const now = await w.views.now();
    expect(now.sessions).toHaveLength(1);
    expect(now.sessions[0]).not.toHaveProperty("title");
    expect(now).not.toHaveProperty("workers");
  });

  it("counts the workers as the runner does, and leaves the count out when the list or the config fails", async () => {
    const w = await world({ config: { maxWorkingSessions: 4 } });
    const asleep: SessionView = { ...session("w6", "worker", "o/r#6", "running"), activity: { state: "idle", since: w.clock.now() - 10 * 60_000 } };
    const all = [five(), asleep, session("w7", "worker", "o/r#7", "exited"), session("m", "manager", "o/r#1", "running")];
    w.setSessions(all);
    const { workers } = await w.views.sessionRows();
    expect(workers).toEqual({ ...workerSlots(liveWorkers(all), 4, w.clock.now()), limit: 4 });
    expect(workers).toEqual({ taken: 1, limit: 4, asleep: 1 });

    w.failConfig();
    const noConfig = await w.views.sessionRows();
    expect(noConfig.rows).toHaveLength(4);
    expect(noConfig).not.toHaveProperty("workers");

    const broken = await world();
    broken.failSessions();
    expect(await broken.views.sessionRows()).toEqual({ rows: [], error: "tmux could not be read" });
  });
});

describe("Needs you: what each item is called", () => {
  const TRACK = parseTicketRef("o/r#1");
  const triage = (state: SessionView["state"], activity?: SessionView["activity"]): SessionView => ({ ...session("klyro-triage", "triage", "friction", state), ...(activity !== undefined ? { activity } : {}) });
  const about = ({ id, label, title, track, ticket, since, decision }: NeedItem) => JSON.parse(JSON.stringify({ id, label, title, track, ticket, since, decision })) as Partial<NeedItem>;
  const abouts = async (w: Awaited<ReturnType<typeof world>>) => {
    const now = await w.views.now();
    nowSchema.parse(now);
    return now.needsYou.map(about);
  };
  const find = async (w: Awaited<ReturnType<typeof world>>, id: string) => (await abouts(w)).filter((n) => n.id === id);
  const iso = (ms: number) => new Date(ms).toISOString();
  const REPO_TRUST = { kind: "approval", session: "clerk", ticket: undefined, askFirst: "loosen-access", repoTrust: { repo: "o/r", expiresAt: "2027-01-10T12:00:00.000Z" } };
  const mergeQuestion = (extra: Record<string, unknown> = {}) => sampleDecision({ id: "merge-4", session: "clerk", kind: "approval", ticket: "o/r#4", pr: "o/r#9", askFirst: "merge", question: "Merge o/r#9 for o/r#4?", ...extra });
  const trustQuestion = (extra: Record<string, unknown> = {}) => sampleTrustDecision({ trust: { session: "klyro-worker-o-r-7", role: "worker", folder: "/work/o/r/7", startedAt: iso(0) }, ...extra });
  const signed = { by: "page", signature: { credentialId: "k", nonce: "n", assertion: {} } } as const;

  it("gives a decision the settings that can change when Klyro asks it, by what it is and never by its text", async () => {
    const w = await world();
    const clerk = (id: string, askFirst: string) => sampleDecision({ id, session: "clerk", kind: "approval", ticket: "o/r#4", askFirst });
    const text = { question: "Change gates.acceptResults, gates.folderTrust and autoMerge?", why: "gates.messagePeople asks." };
    const posts: ReadonlyArray<readonly [Record<string, unknown>, unknown]> = [
      [mergeQuestion({ track: "x/y#8" }), [{ key: "track.autoMerge", track: "x/y#8" }, { key: "gates.sensitiveExcept" }]],
      [clerk("accept-4-x", "merge"), [{ key: "gates.acceptResults" }]],
      [sampleDecision({ id: "message", askFirst: "message-people" }), [{ key: "gates.messagePeople" }]],
      [sampleDecision({ id: "breaking", askFirst: "breaking-changes" }), [{ key: "gates.breakingChanges" }]],
      [trustQuestion(), [{ key: "gates.folderTrust" }]],
      [trustQuestion({ id: "trust-m-1", trust: { session: "klyro-manager-o-r-1", role: "manager", folder: "/work/o/r", startedAt: iso(0) } }), undefined],
      [sampleDecision({ id: "repo-trust-0123456789abcdef", ...REPO_TRUST }), undefined],
      [clerk("finding-4-x", "merge"), undefined],
      [clerk("close-track-1-x", "merge"), undefined],
      ...["production", "delete-data", "loosen-access", "merge"].map((askFirst) => [sampleDecision({ id: `own-${askFirst}`, askFirst }), undefined] as const),
      [sampleDecision({ id: "merge-own", kind: "approval", askFirst: "merge", ...text }), undefined],
      [sampleDecision({ id: "accept-own", kind: "approval", ...text }), undefined],
      [sampleDecision({ id: "plain", ...text }), undefined],
    ];
    for (const [post] of posts) await w.store.post(post);
    const views = withDecisionSettings((await w.store.list()).map((decision) => ({ decision })));
    expect(Object.fromEntries(views.map((v) => [v.decision.posted.id, v.settings]))).toEqual(Object.fromEntries(posts.map(([post, settings]) => [post.id, settings])));
    for (const view of views) expect("settings" in view).toBe(view.settings !== undefined);
  });

  it("names a decision by its kind, with its question as the title and its own id", async () => {
    const w = await world();
    await w.store.post(sampleDecision({ id: "cache", ticket: "https://github.com/o/r/issues/2" }));
    await w.store.post(mergeQuestion());
    await w.store.post(trustQuestion());
    await w.store.post(sampleDecision({ id: "repo-trust-0123456789abcdef", ...REPO_TRUST, question: "Trust new worker folders of o/r?" }));
    await w.store.post(sampleDecision({ id: "merge-look", question: "Merge the two caches?", track: "x/y#8" }));
    const since = iso(w.clock.now());
    const got = (await abouts(w)).filter((n) => !n.id?.includes(":"));
    expect(got).toHaveLength(5);
    expect(got).toEqual(
      expect.arrayContaining([
        { id: "cache", label: "Decision", title: "Which cache should the CLI use?", track: "o/r#1", ticket: "o/r#2", since },
        { id: "merge-4", label: "Merge", title: "Merge o/r#9 for o/r#4?", track: "o/r#1", ticket: "o/r#4", since },
        { id: "trust-w-1", label: "Folder trust", title: "Trust the folder of the worker for o/r#2?", track: "o/r#1", ticket: "o/r#2", since },
        { id: "repo-trust-0123456789abcdef", label: "Folder trust", title: "Trust new worker folders of o/r?", track: "o/r#1", since },
        // On a track that is not registered: no `track`. Only the clerk's own question is a Merge.
        { id: "merge-look", label: "Decision", title: "Merge the two caches?", ticket: "o/r#2", since },
      ]),
    );
  });

  it("sends a question of 300 characters whole, with its control characters escaped", async () => {
    const w = await world();
    const question = `${"q".repeat(299)}?`;
    await w.store.post(sampleDecision({ id: "long", question }));
    await w.store.post(sampleDecision({ id: "odd", question: "Which\u202e one?" }));
    expect((await find(w, "long"))[0]?.title).toBe(question);
    expect((await find(w, "odd"))[0]?.title).toBe("Which\\u202e one?");
  });

  it("lists a decision whose answer still lacks its signature, or whose check fails, and no settled, withdrawn or acted-on one", async () => {
    const w = await world();
    for (const id of ["unsigned", "broken", "settled", "acted", "withdrawn"]) await w.store.post(sampleDecision({ id, askFirst: "merge" }));
    for (const id of ["unsigned", "broken", "settled", "acted"]) await w.store.answer(id, { chosen: "disk", ...signed });
    await w.store.acted("acted", "disk");
    await w.store.withdraw("withdrawn", "no longer needed");
    w.setSettledBy((d) => {
      if (d.posted.id === "broken") throw new Error("passkey.json could not be read");
      return d.posted.id === "settled";
    });
    const now = await w.views.now();
    expect(now.needsYou.filter((n) => n.kind === "decision").map((n) => n.id).sort()).toEqual(["broken", "unsigned"]);
    expect(now.needsYou.some((n) => n.id === "ticket:o/r#5")).toBe(true);
    expect(now.tracks).toHaveLength(1);
  });

  it("checks no signature of an answer that never needs one, which is settled as it is", async () => {
    const w = await world();
    const checked: string[] = [];
    for (const id of ["plain", "risky"]) await w.store.post(sampleDecision({ id, ...(id === "risky" ? { askFirst: "production" } : {}) }));
    for (const id of ["plain", "risky"]) await w.store.answer(id, { chosen: "disk", ...signed });
    w.setSettledBy((d) => {
      checked.push(d.posted.id);
      return false;
    });
    expect((await w.views.now()).needsYou.filter((n) => n.kind === "decision").map((n) => n.id)).toEqual(["risky"]);
    expect(checked).toEqual(["risky"]);
  });

  it("names the sign-in item once for every session, since the first of them stopped", async () => {
    const w = await world();
    const activity = (since: number) => ({ state: "stalled" as const, since, detail: "a login problem", failure: { retries: 0, runAt: since, ownerOnly: true, error: "authentication_failed" as const } });
    const first = w.clock.now() - 9 * 60_000;
    w.setSessions([{ ...session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), activity: activity(first + 60_000) }, triage("running", activity(first))]);
    expect(await find(w, "sign-in:sessions")).toEqual([{ id: "sign-in:sessions", label: "Sign-in", title: "Sign in again?", since: iso(first) }]);
    // The manager's own check adds no second item.
    expect(await find(w, "manager:o/r#1")).toEqual([]);
  });

  describe("what the clerk raised about a PR", () => {
    const finding = (extra: Partial<RaisedItem> = {}): RaisedItem => ({ track: "o/r#1", ticket: "O/R#2", session: "clerk", state: "finding-action-failed", since: 60_000, at: 90_000, text: findingStuckText("O/r#10", "finding-abc", "abc"), ...extra });
    const failed = (extra: Partial<RaisedItem> = {}): RaisedItem => ({ ...finding(), state: "merge-question-failed", text: failedQuestionText("O/r#10", "o/r#2", "/Users/x: EACCES"), reason: "/Users/x: EACCES", ...extra });
    const stuck = (extra: Partial<RaisedItem> = {}): RaisedItem => ({ ...finding(), state: "review-stuck", text: "O/r#10: o/r#2 waits in review with no approval on aaaaaaa (review required)", ...extra });
    const refs = { track: "o/r#1", ticket: "O/R#2" };

    it("names a finding, a failed merge question and a stuck review by the PR and the ticket's title", async () => {
      const w = await world();
      w.setEscalations([finding(), failed(), stuck()]);
      const got = [
        { id: "finding:o/r#10", label: "Finding", title: "Klyro could not accept a finding on Ticket 2", ...refs, since: iso(60_000) },
        { id: "merge-question:o/r#10", label: "Merge", title: "Klyro could not ask you to merge Ticket 2", ...refs },
        { id: "review:o/r#10", label: "Stuck review", title: "Get the review of Ticket 2 going again?", ...refs, since: iso(60_000) },
      ];
      const raised = async () => (await abouts(w)).filter((n) => n.id?.endsWith("#10"));
      expect(await raised()).toEqual(got);
      // Written again by a later run: the same start, or none.
      w.clock.advance(60_000);
      w.setEscalations([finding({ at: 150_000 }), failed({ since: 150_000, at: 150_000 }), stuck({ at: 150_000 })]);
      expect(await raised()).toEqual(got);
    });

    it("uses the ref of a ticket no board has, and the track where no PR or ticket reads", async () => {
      const w = await world();
      await w.registry.setName(TRACK, "Portal");
      w.setEscalations([
        finding({ ticket: "o/r#77" }),
        finding({ ticket: undefined, text: "no pr" }),
        failed({ ticket: "nonsense", text: "no pr" }),
        stuck({ ticket: undefined, track: "x/Y#3", text: "no pr" }),
      ]);
      const got = (await abouts(w)).filter((n) => /^(finding|merge-question|review):/.test(n.id ?? ""));
      expect(got).toEqual([
        { id: "finding:o/r#10", label: "Finding", title: "Klyro could not accept a finding on o/r#77", track: "o/r#1", ticket: "o/r#77", since: iso(60_000) },
        { id: "finding:o/r#1", label: "Finding", title: "Klyro could not accept a finding on a ticket on Portal", track: "o/r#1", since: iso(60_000) },
        { id: "merge-question:o/r#1", label: "Merge", title: "Klyro could not ask you to merge a ticket on Portal", track: "o/r#1" },
        { id: "review:x/y#3", label: "Stuck review", title: "Get the review of a ticket on x/Y#3 going again?", since: iso(60_000) },
      ]);
    });

    it("gives two items about one PR different ids, the same in a later answer", async () => {
      const w = await world();
      w.setEscalations([finding(), finding({ text: findingStuckText("o/r#10", "finding-def", "def") }), finding({ text: findingStuckText("o/r#10", "finding-ghi", "ghi") }), stuck()]);
      const ids = async () => (await w.views.now()).needsYou.map((n) => n.id);
      const first = await ids();
      expect(first.filter((id) => id?.startsWith("finding:"))).toEqual(["finding:o/r#10", "finding:o/r#10~2", "finding:o/r#10~3"]);
      expect(new Set(first).size).toBe(first.length);
      w.clock.advance(5 * 60_000);
      expect(await ids()).toEqual(first);
    });
  });

  it("never gives out an id twice, also when one looks like a second one", () => {
    const item = (id: string) => ({ kind: "health" as const, text: id, id, label: "x", title: "x" });
    expect(uniqueIds(["a", "a~2", "a", "a"].map(item)).map((n) => n.id)).toEqual(["a", "a~2", "a~3", "a~4"]);
  });

  it("names a stuck worker by its ticket, and a stalled manager and triage by their role", async () => {
    const w = await world({ titles: { "o/r#1": "Cache work" } });
    const since = w.clock.now() - 20 * 60_000;
    const worker = { ...session("klyro-worker-o-r-2", "worker", "o/r#2", "running", "o/r#1"), activity: { state: "quiet" as const, since } };
    const manager = { ...session("klyro-manager-o-r-1", "manager", "o/r#1", "running"), activity: { state: "idle" as const, since } };
    w.setSessions([worker, manager, triage("running", { state: "quiet", since })]);
    w.setEscalations([{ track: "o/r#1", ticket: "o/r#2", session: "klyro-worker-o-r-2", state: "quiet", since, at: since, text: "o/r#2: worker quiet" }]);
    w.setStalls(() => [{ cause: "unclassified", ownerOnly: false, track: "o/r#1", session: "klyro-manager-o-r-1", role: "manager", since: since + 60_000, fixes: 0, health: { at: since } }]);
    const name = (await w.views.trackNames()).names[0]?.name;
    expect(name).not.toBe("o/r#1");
    expect((await abouts(w)).filter((n) => n.id?.startsWith("session:"))).toEqual([
      { id: "session:klyro-worker-o-r-2", label: "Stalled worker", title: "Get the worker on Ticket 2 going again?", track: "o/r#1", ticket: "o/r#2", since: iso(since) },
      { id: "session:klyro-manager-o-r-1", label: "Stalled manager", title: `Get the manager of ${name} going again?`, track: "o/r#1", since: iso(since + 60_000) },
      { id: "session:klyro-triage", label: "Stalled triage", title: "Get the daily triage going again?", since: iso(since) },
    ]);
  });

  it("names the clerk's record, an unread track, a broken ticket, setup checks and the manager's check", async () => {
    const w = await world();
    await w.registry.setName(TRACK, "Portal");
    w.failMergeHolds();
    w.setStallCheck(true);
    w.setStalls(() => {
      throw new Error("clerk.json could not be read");
    });
    w.setSessions([]);
    w.setExtraChecks([{ name: "gh", status: "fail", detail: "/Users/x/.config: not signed in" }, { name: GITHUB_BUDGET_CHECK, status: "warn", detail: "low" }]);
    await w.views.now();
    w.setNext(() => {
      throw new Error("bad gateway at /Users/x");
    });
    w.views.dropBoard(TRACK);
    expect(await abouts(w)).toEqual([
      { id: "clerk:record", label: "Klyro", title: "Klyro cannot read the clerk's record" },
      { id: "track:o/r#1", label: "Track", title: "Klyro cannot read Portal", track: "o/r#1" },
      { id: "ticket:o/r#5", label: "Ticket", title: "Fix the status of Ticket 5?", track: "o/r#1", ticket: "o/r#5" },
      { id: "check:stalls", label: "Setup check", title: 'Fix the setup check "stalls"?' },
      { id: "check:gh", label: "Setup check", title: 'Fix the setup check "gh"?' },
      { id: `check:${GITHUB_BUDGET_CHECK}`, label: "Setup check", title: `Fix the setup check "${GITHUB_BUDGET_CHECK}"?` },
      { id: "manager:o/r#1", label: "Manager", title: "Look at the manager of Portal?", track: "o/r#1" },
    ]);
  });

  it("gives a manager's check a start only when the manager's activity is why it warns", async () => {
    const w = await world();
    const since = w.clock.now() - 60_000;
    const manager = (state: SessionView["state"], activity: "quiet" | "working"): SessionView => ({ ...session("klyro-manager-o-r-1", "manager", "o/r#1", state), activity: { state: activity, since } });
    const check = async () => (await find(w, "manager:o/r#1"))[0];
    w.setSessions([manager("running", "quiet")]);
    expect((await check())?.since).toBe(iso(since));
    w.setSessions([manager("needs-attention", "working")]);
    expect(await check()).toEqual({ id: "manager:o/r#1", label: "Manager", title: "Look at the manager of o/r#1?", track: "o/r#1" });
    w.setSessions([manager("exited", "quiet")]);
    expect(await check()).not.toHaveProperty("since");
  });

  it("escapes a ticket's title and sends markup in one unchanged, as text", async () => {
    const w = await world();
    w.setNext(() => trackView([ticket(5, "review", { title: "Bad\nline\u001b[2J <img src=x>", statusProblem: "two status labels" })]));
    expect((await find(w, "ticket:o/r#5"))[0]?.title).toBe("Fix the status of Bad\\u000aline\\u001b[2J <img src=x>?");
  });

  describe("a held ticket's decision", () => {
    const heldWorld = async () => {
      const w = await world();
      w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }]]);
      return { w, held: async () => find(w, "held:o/r#4") };
    };
    const HELD = { id: "held:o/r#4", label: "Merge", title: "Merge Ticket 4?", track: "o/r#1", ticket: "o/r#4" };

    it("is its merge question while that waits, and the item goes once it is settled, withdrawn or acted on", async () => {
      const { w, held } = await heldWorld();
      await w.store.post(mergeQuestion());
      expect(await held()).toEqual([{ ...HELD, decision: "merge-4" }]);
      await w.store.answer("merge-4", { chosen: "disk", ...signed });
      expect(await held()).toEqual([{ ...HELD, decision: "merge-4" }]);
      w.setSettledBy(() => {
        throw new Error("passkey.json could not be read");
      });
      expect(await held()).toEqual([{ ...HELD, decision: "merge-4" }]);
      w.setSettled(true);
      expect(await held()).toEqual([]);
      w.setSettled(false);
      await w.store.acted("merge-4", "disk");
      expect(await held()).toEqual([]);
      const other = await heldWorld();
      await other.w.store.post(mergeQuestion());
      await other.w.store.withdraw("merge-4", "stale");
      expect(await other.held()).toEqual([]);
    });

    it("is absent when no question is recorded or it is not in the store, and an unsigned approval of the head ends the item", async () => {
      const { w, held } = await heldWorld();
      expect(await held()).toEqual([HELD]);
      w.setMergeHolds([["o/r#4", { pr: "o/r#9" }]]);
      expect(await held()).toEqual([HELD]);
      await w.registry.setSwitch(TRACK, "requireSignature", "false");
      w.setMergeHolds([["o/r#4", { pr: "o/r#9", approved: true }]]);
      expect(await held()).toEqual([]);
    });
  });

  describe("a session at its folder-trust prompt", () => {
    const TRUST = { id: "trust:klyro-worker-o-r-7", label: "Folder trust", title: "Trust the folder of the worker on o/r#7?", ticket: "o/r#7" };

    it("names its trust question while that waits, is none while a signed answer waits for the clerk, and is back after", async () => {
      const w = await world();
      const item = async () => find(w, TRUST.id);
      expect(await item()).toEqual([TRUST]);
      await w.store.post(trustQuestion());
      expect(await item()).toEqual([{ ...TRUST, decision: "trust-w-1" }]);
      await w.store.answer("trust-w-1", { chosen: "trust", ...signed });
      expect(await item()).toEqual([{ ...TRUST, decision: "trust-w-1" }]);
      w.setSettled(true);
      expect(await item()).toEqual([]);
      w.setSettled(false);
      await w.store.acted("trust-w-1", "trust");
      expect(await item()).toEqual([TRUST]);
      await w.store.post(trustQuestion({ id: "trust-w-2" }));
      await w.store.withdraw("trust-w-2", "restarted");
      expect(await item()).toEqual([TRUST]);
    });

    it.each(["trust", "dont-trust"])("leaves the view and the count while the signed answer %s about this run waits for the clerk, and only then", async (chosen) => {
      const w = await world();
      const seen = async () => {
        const { needsYou } = await w.views.now();
        expect((await w.views.waiting()).waiting).toBe(needsYou.filter((n) => n.decision === undefined).length);
        return needsYou.filter((n) => n.id === TRUST.id).length;
      };
      const options = ["trust", "dont-trust"].map((id) => ({ id, label: id, effect: "e", example: "x" }));
      await w.store.post(trustQuestion({ options }));
      expect(await seen()).toBe(1);
      await w.store.answer("trust-w-1", { chosen, ...signed });
      expect(await seen()).toBe(1);
      w.setSettled(true);
      expect(await seen()).toBe(0);
      // The clerk marks the decision before it presses, and the press can fail.
      await w.store.acted("trust-w-1", chosen);
      expect(await seen()).toBe(1);
    });

    it("stays beside a signed answer about an earlier run, and after its question was withdrawn", async () => {
      const w = await world();
      w.setSettled(true);
      await w.store.post(trustQuestion({ trust: { session: "klyro-worker-o-r-7", role: "worker", folder: "/work/o/r/7", startedAt: iso(1000) } }));
      await w.store.answer("trust-w-1", { chosen: "trust", ...signed });
      expect(await find(w, TRUST.id)).toEqual([TRUST]);
      await w.store.post(trustQuestion({ id: "trust-w-2" }));
      await w.store.withdraw("trust-w-2", "restarted");
      expect(await find(w, TRUST.id)).toEqual([TRUST]);
      expect((await w.views.waiting()).waiting).toBe((await w.views.now()).needsYou.filter((n) => n.decision === undefined).length);
    });

    it("does not name a question about an earlier run of the session, or about another session", async () => {
      const w = await world();
      await w.store.post(trustQuestion({ trust: { session: "klyro-worker-o-r-7", role: "worker", folder: "/work/o/r/7", startedAt: iso(1000) } }));
      await w.store.post(trustQuestion({ id: "trust-w-2", trust: { session: "klyro-worker-o-r-8", role: "worker", folder: "/work/o/r/8", startedAt: iso(0) } }));
      const now = await w.views.now();
      const item = now.needsYou.find((n) => n.id === TRUST.id);
      expect(item).toBeDefined();
      expect(item).not.toHaveProperty("decision");
      // The words keep today's match, by the session's name.
      expect(item?.text).toContain("asks in Decisions");
    });

    it("is one item for a manager, with and without an open question, and has its own title for the triage", async () => {
      const w = await world();
      const since = w.clock.now() - 60_000;
      w.setSessions([{ ...session("klyro-manager-o-r-1", "manager", "o/r#1", "needs-trust"), activity: { state: "waiting-permission", since } }, triage("needs-trust")]);
      const manager = { id: "trust:klyro-manager-o-r-1", label: "Folder trust", title: "Trust the folder of the manager of o/r#1?", track: "o/r#1", since: iso(since) };
      const sessions = async () => (await abouts(w)).filter((n) => /^(trust|manager|session):/.test(n.id ?? ""));
      const other = { id: "trust:klyro-triage", label: "Folder trust", title: "Trust the folder of the daily triage?" };
      expect(await sessions()).toEqual([manager, other]);
      await w.store.post(trustQuestion({ trust: { session: "klyro-manager-o-r-1", role: "manager", folder: "/work", startedAt: iso(0) } }));
      expect(await sessions()).toEqual([{ ...manager, decision: "trust-w-1" }, other]);
      // Its check still shows with the health checks.
      expect((await w.views.now()).health.find((h) => h.name === "manager o/r#1")?.status).toBe("warn");
    });
  });
});

describe("GET /now/waiting: the count", () => {
  const TRACK = parseTicketRef("o/r#1");
  const countWorld = async (options: Parameters<typeof world>[0] = {}) => {
    const w = await world(options);
    return { ...w, count: async () => waitingSchema.parse(await w.views.waiting()).waiting };
  };
  const shownRows = async (w: Awaited<ReturnType<typeof world>>) => (await w.views.now()).needsYou.filter((n) => n.decision === undefined).length;
  /** A track read the test ends by hand; `started` resolves once a view or a count asked for it. */
  const heldRead = () => {
    let end: (view: TrackView) => void = () => {};
    let start: () => void = () => {};
    const result = new Promise<TrackView>((resolve) => (end = resolve));
    const started = new Promise<void>((resolve) => (start = resolve));
    const read = () => {
      start();
      return result;
    };
    return { read, end, started };
  };
  const broken = (count: number) => trackView(Array.from({ length: count }, (_, i) => ticket(i + 20, "review", { statusProblem: "two status labels" })));

  it("counts the items that name no decision, with one item of every type at once", async () => {
    let reviews = 0;
    const w = await countWorld({ reviewDetail: async () => ((reviews += 1), Promise.reject(new Error("down"))) });
    const since = w.clock.now() - 60_000;
    const login = { state: "stalled" as const, since, detail: "a login problem", failure: { retries: 0, runAt: since, ownerOnly: true, error: "authentication_failed" as const } };
    w.setTickets({ "o/r#8": { track: "o/r#1", status: "working", closed: false, ciPending: false } });
    w.setSessions([
      { ...session("klyro-worker-o-r-8", "worker", "o/r#8", "running", "o/r#1"), activity: login },
      { ...session("klyro-worker-o-r-2", "worker", "o/r#2", "running"), activity: { state: "quiet", since } },
      session("klyro-worker-o-r-7", "worker", "o/r#7", "needs-trust"),
      session("klyro-worker-o-r-9", "worker", "o/r#9", "needs-trust"),
    ]);
    const clerk = (state: string, text: string): RaisedItem => ({ track: "o/r#1", ticket: "o/r#2", session: "clerk", state, since, at: since, text, reason: "x" });
    w.setEscalations([
      clerk("finding-action-failed", findingStuckText("o/r#10", "finding-abc", "abc")),
      clerk("merge-question-failed", failedQuestionText("o/r#10", "o/r#2", "x")),
      clerk("review-stuck", "o/r#10: o/r#2 waits in review with no approval on aaaaaaa (review required)"),
      { track: "o/r#1", ticket: "o/r#2", session: "klyro-worker-o-r-2", state: "quiet", since, at: since, text: "o/r#2: worker quiet" },
    ]);
    w.setExtraChecks([{ name: "gh", status: "fail", detail: "x" }]);
    w.setMergeHolds([["o/r#4", { pr: "o/r#9", question: "merge-4" }], ["o/r#11", { pr: "o/r#12" }]]);
    w.setNext(() => trackView([ticket(4, "held"), ticket(11, "held"), ticket(5, "review", { statusProblem: "two status labels" })]));
    await w.store.post(sampleDecision({ id: "merge-4", session: "clerk", kind: "approval", ticket: "o/r#4", pr: "o/r#9", askFirst: "merge" }));
    await w.store.post(sampleTrustDecision({ trust: { session: "klyro-worker-o-r-7", role: "worker", folder: "/work", startedAt: new Date(0).toISOString() } }));
    await w.registry.add(parseTicketRef("o/r#90"), new Date(0));
    const count = await w.count();
    expect(reviews).toBe(0);
    const { needsYou } = await w.views.now();
    expect(reviews).toBe(1);
    const types = new Set(needsYou.map((n) => (n.kind === "decision" ? "decision" : n.id?.split(":")[0])));
    expect([...types].sort()).toEqual(["check", "decision", "finding", "held", "manager", "merge-question", "review", "session", "sign-in", "ticket", "trust"]);
    expect(needsYou.filter((n) => n.decision !== undefined).map((n) => n.id).sort()).toEqual(expect.arrayContaining(["held:o/r#4", "trust:klyro-worker-o-r-7"]));
    expect(count).toBe(needsYou.filter((n) => n.decision === undefined).length);
    // The two that need something unreadable.
    w.failMergeHolds();
    w.setNext(() => {
      throw new Error("bad gateway");
    });
    for (const n of [1, 90]) w.views.dropBoard(parseTicketRef(`o/r#${n}`));
    const failed = await w.count();
    const after = (await w.views.now()).needsYou;
    expect(after.map((n) => n.id)).toEqual(expect.arrayContaining(["clerk:record", "track:o/r#1"]));
    expect(failed).toBe(after.filter((n) => n.decision === undefined).length);
  });

  it("is 0 when nothing waits, and answers the time", async () => {
    const w = await countWorld();
    w.setNext(() => trackView([ticket(2, "ready")]));
    w.setSessions([session("klyro-manager-o-r-1", "manager", "o/r#1", "running")]);
    expect(await w.views.waiting()).toEqual({ at: new Date(w.clock.now()).toISOString(), waiting: 0 });
    expect(await shownRows(w)).toBe(0);
  });

  it("takes tracks and checks from copies under ten minutes old, while a view reads them after one and five", async () => {
    const w = await countWorld();
    await w.views.now();
    w.clock.advance(9 * 60_000);
    // Decisions are never kept.
    const before = await w.count();
    await w.store.post(sampleDecision({ id: "cache" }));
    expect(await w.count()).toBe(before + 1);
    expect([w.reads(), w.doctorRuns()]).toEqual([1, 1]);
    w.clock.advance(COUNT_TTL_MS - 9 * 60_000);
    await w.count();
    expect([w.reads(), w.doctorRuns()]).toEqual([2, 2]);
    // What the count read serves the next view too.
    await w.views.now();
    expect([w.reads(), w.doctorRuns()]).toEqual([2, 2]);
    w.clock.advance(TRACK_TTL_MS);
    await w.views.now();
    expect([w.reads(), w.doctorRuns()]).toEqual([3, 2]);
    w.clock.advance(HEALTH_TTL_MS - TRACK_TTL_MS);
    await w.views.now();
    expect([w.reads(), w.doctorRuns()]).toEqual([4, 3]);
  });

  it("tries a track and the checks that failed again after one minute, not before, while a view runs the checks at once", async () => {
    const w = await countWorld();
    w.failDoctor();
    w.setNext(() => {
      throw new Error("bad gateway");
    });
    const failed = await w.count();
    w.clock.advance(COUNT_RETRY_MS - 1);
    expect(await w.count()).toBe(failed);
    expect([w.reads(), w.doctorRuns()]).toEqual([1, 1]);
    w.clock.advance(1);
    await w.count();
    expect([w.reads(), w.doctorRuns()]).toEqual([2, 2]);
    await w.views.now();
    expect([w.reads(), w.doctorRuns()]).toEqual([2, 3]);
    // One good run ends it.
    w.failDoctor(false);
    w.clock.advance(COUNT_RETRY_MS);
    await w.count();
    w.clock.advance(COUNT_RETRY_MS);
    await w.count();
    expect(w.doctorRuns()).toBe(4);
  });

  it("tries failed checks again after a minute also when an older good copy is kept", async () => {
    const w = await countWorld();
    await w.count();
    w.clock.advance(HEALTH_TTL_MS);
    w.failDoctor();
    await w.views.now();
    expect(w.doctorRuns()).toBe(2);
    // As the view just showed it: with the failed run's item.
    const failed = await w.count();
    expect(w.doctorRuns()).toBe(2);
    w.failDoctor(false);
    w.clock.advance(COUNT_RETRY_MS);
    expect(await w.count()).toBe(failed - 1);
    expect(w.doctorRuns()).toBe(3);
  });

  it("reads each track once for counts and views that come at the same time, and again for a refresh", async () => {
    const w = await countWorld();
    await Promise.all([w.count(), w.count(), w.views.now()]);
    expect([w.reads(), w.doctorRuns()]).toEqual([1, 1]);
    w.clock.advance(COUNT_TTL_MS);
    const old = heldRead();
    w.setNext(old.read);
    const count = w.count();
    await old.started;
    w.setNext(() => broken(1));
    await w.views.now({ refresh: true });
    expect(w.reads()).toBe(3);
    old.end(broken(1));
    await count;
  });

  it("reads a dropped track again at the next count, whatever its age", async () => {
    const w = await countWorld();
    await w.count();
    w.views.dropBoard(TRACK);
    w.setNext(() => broken(3));
    const more = await w.count();
    expect(w.reads()).toBe(2);
    w.views.dropBoard(TRACK);
    w.setNext(() => broken(1));
    expect(await w.count()).toBe(more - 2);
  });

  it.each([
    ["with a kept copy", true],
    ["with no kept copy", false],
  ])("lets go of a read in flight when its track is dropped, %s", async (_case, kept) => {
    const w = await countWorld();
    if (kept) {
      await w.count();
      w.clock.advance(COUNT_TTL_MS);
    }
    const old = heldRead();
    w.setNext(old.read);
    const first = w.count();
    await old.started;
    const started = w.reads();
    expect(started).toBe(kept ? 2 : 1);
    w.views.dropBoard(TRACK);
    w.setNext(() => broken(3));
    const fresh = await w.count();
    expect(w.reads()).toBe(started + 1);
    old.end(broken(1));
    expect(await first).toBe(fresh - 2);
    // The older read ended last and replaced nothing.
    expect(await w.count()).toBe(fresh);
    expect(w.reads()).toBe(started + 1);
  });

  it("starts a new read after one that ended with something not an Error", async () => {
    const w = await countWorld();
    w.setNext(() => Promise.reject(null));
    await expect(w.count()).rejects.toThrow();
    w.setNext(() => broken(3));
    await w.count();
    expect(w.reads()).toBe(2);
  });

  it("does not keep the read a drop let go of, when it ends before the next count", async () => {
    const w = await countWorld();
    const old = heldRead();
    w.setNext(old.read);
    const first = w.count();
    await old.started;
    w.views.dropBoard(TRACK);
    old.end(broken(1));
    await first;
    w.setNext(() => broken(3));
    await w.count();
    expect(w.reads()).toBe(2);
  });

  it("never lets a read a refresh overtook replace the refresh's result", async () => {
    const w = await countWorld();
    const old = heldRead();
    w.setNext(old.read);
    const first = w.count();
    await old.started;
    w.setNext(() => broken(3));
    await w.views.now({ refresh: true });
    old.end(broken(1));
    await first;
    expect((await w.views.now()).tracks[0]?.columns.review).toHaveLength(3);
    expect(w.reads()).toBe(2);
  });
});
