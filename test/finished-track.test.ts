import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { createClerk, trackRegistry } from "../src/context.js";
import { Inbox } from "../src/decisions/inbox.js";
import { PasskeyStore } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { createGitHubClient } from "../src/github/client.js";
import { closeIssue } from "../src/github/issues.js";
import { SearchCache } from "../src/github/search-cache.js";
import { Clerk } from "../src/pipeline/clerk.js";
import { closeQuestionId } from "../src/pipeline/finished-track.js";
import { ClerkStateStore } from "../src/pipeline/state.js";
import { parseTicketRef } from "../src/refs.js";
import type { SessionView } from "../src/sessions/service.js";
import { createTrackers } from "../src/tracker/registry.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { TrackService } from "../src/tracks/service.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const TRACK = "o/r#1";
const T = parseTicketRef(TRACK);
const DONE = { state: "CLOSED" as const, labels: ["klyro:done"] };

/** A track o/r#1 whose tickets o/r#2 and o/r#3 are closed and done, with its manager running. */
async function world(switches: Record<string, string> = {}) {
  const gh = new FakeGitHub();
  for (const name of ["new", "ready", "working", "review", "held", "done", "track"]) gh.repoLabels.set("o/r", (gh.repoLabels.get("o/r") ?? new Set()).add(`klyro:${name}`));
  gh.addIssue(TRACK, { labels: ["klyro:track"], subIssues: ["o/r#2", "o/r#3"] });
  gh.addIssue("o/r#2", DONE);
  gh.addIssue("o/r#3", DONE);
  const dir = await tempDir();
  const clock = new FakeClock();
  const client = createGitHubClient({ outgoing: undefined, token: "t", fetch: gh.fetch, throttle: false, onWarn: () => {} });
  const registry = new TrackRegistry(join(dir, "tracks.json"), undefined, async () => parseConfig({}).gates);
  await registry.add(T, new Date(clock.now()));
  for (const [name, value] of Object.entries(switches)) await registry.setSwitch(T, name, value);
  const tracks = new TrackService({
    trackers: createTrackers(client),
    registry,
    cache: new SearchCache({ dir: join(dir, "cache"), clock, spacingMs: 0 }),
    clock,
  });
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const store = new DecisionStore({ dir: join(dir, "decisions"), clock });
  const inbox = new Inbox({
    store,
    passkeys: new PasskeyStore(join(dir, "passkey.json")),
    registry,
    events,
    blindPick: async () => ({ state: "failed", error: "not in tests" }),
    url: "http://localhost:6767/inbox",
    now: () => clock.now(),
  });
  const session = (name: string, role: "manager" | "worker", ref: string): SessionView => ({
    record: { name, role, ref, cwd: "/w", startedAt: new Date(clock.now()).toISOString() },
    state: "running",
  });
  const sessions = [session("m-1", "manager", TRACK), session("m-9", "manager", "o/r#9")];
  const fail = { stop: undefined as Error | undefined, close: undefined as Error | undefined, remove: undefined as Error | undefined, linked: undefined as Error | undefined };
  /** What happens right before each read of the track by the clerk, one per read. */
  const beforeRead: Array<() => unknown> = [];
  const order: string[] = [];
  const run = async (options: { dryRun?: boolean; inbox?: boolean } = {}) => {
    clock.advance(60_000);
    return new Clerk({
      tracks: {
        readTrustedConversation: () => Promise.reject(new Error("not in tests")),
        read: async (ref) => {
          await beforeRead.shift()?.();
          return tracks.read(ref);
        },
        readTicket: tracks.readTicket.bind(tracks),
        setStatus: tracks.setStatus.bind(tracks),
        readBrief: tracks.readBrief.bind(tracks),
        readResult: tracks.readResult.bind(tracks),
      },
      registry,
      removeTrack: async (ref) => {
        if (fail.remove !== undefined) throw fail.remove;
        order.push("remove");
        return tracks.remove(ref);
      },
      sessions: {
        list: async () => [...sessions],
        trustProblems: async () => [],
        answerTrust: async () => {},
        readScreen: async () => undefined,
        send: async () => ({}) as never,
        restart: async () => ({ kind: "not-gone" }) as const,
        compact: async () => ({}) as never,
        endUnproven: async () => undefined,
        stop: async (name) => {
          if (fail.stop !== undefined) throw fail.stop;
          order.push(`stop ${name}`);
          return sessions.splice(sessions.findIndex((s) => s.record.name === name), 1)[0] as SessionView;
        },
      },
      events,
      pulls: {
        linked: async () => {
          if (fail.linked !== undefined) throw fail.linked;
          return [];
        },
        merge: async () => {},
        body: async () => "",
        viewer: async () => "owner",
        closeIssue: async (ref) => {
          if (fail.close !== undefined) throw fail.close;
          order.push("close");
          await closeIssue(client, ref);
        },
      },
      state: new ClerkStateStore(join(dir, "clerk.json")),
      stateDir: dir,
      clock,
      watchdog: parseConfig({ watchdog: { thresholdMinutes: 240 } }).watchdog,
      budgetGuardPercent: 20,
      ...(options.inbox === false ? {} : { inbox }),
      ...(options.dryRun === true ? { dryRun: true } : {}),
    }).run();
  };
  const questions = async () => (await store.list()).filter((d) => d.posted.id.startsWith("close-track-"));
  const answer = async (chosen: string) => {
    const open = (await questions()).find((d) => d.status === "open");
    clock.advance(1000);
    return inbox.answer(open?.posted.id ?? "none", { chosen, by: "cli" });
  };
  const addTicket = (ref: string, fields: Parameters<FakeGitHub["addIssue"]>[1] = { labels: ["klyro:new"] }) => {
    gh.addIssue(ref, fields);
    gh.issue(TRACK).subIssues.push(ref);
  };
  const types = async () => (await events.read(T)).map((e) => e.type);
  return { gh, clock, registry, store, inbox, sessions, session, fail, beforeRead, order, run, questions, answer, addTicket, types };
}

describe("a finished track", () => {
  it("is asked about once, with no floor reminder", async () => {
    const w = await world();
    expect((await w.run()).actions).toEqual(["ask in the inbox whether to close o/r#1"]);
    await w.run();
    const [asked, ...more] = await w.questions();
    expect(more).toEqual([]);
    expect(asked?.posted).toMatchObject({ track: TRACK, session: "clerk", kind: "approval", question: "All 2 of its tickets are closed. Close the track o/r#1?", recommended: "close" });
    expect(asked?.posted.askFirst).toBeUndefined();
    expect(await w.types()).not.toContain("ready-low");
    expect(w.order).toEqual([]);
  });

  it("closes the issue, stops only its manager and removes the track on yes, in that order", async () => {
    const w = await world();
    await w.run();
    await w.answer("close");
    await w.run();
    expect(w.order).toEqual(["close", "stop m-1", "remove"]);
    expect(w.gh.issue(TRACK).state).toBe("CLOSED");
    expect(w.gh.issue(TRACK).labels).not.toContain("klyro:track");
    expect(await w.registry.list()).toEqual([]);
    expect(w.sessions.map((s) => s.record.name)).toEqual(["m-9"]);
    expect((await w.questions())[0]?.acted?.chosen).toBe("close");
    // Added again, it is not closed on the old answer: the owner is asked afresh.
    w.gh.issue(TRACK).state = "OPEN";
    await w.registry.add(T, new Date(w.clock.now()));
    await w.run();
    await w.run();
    expect(await w.registry.list()).toHaveLength(1);
    expect((await w.questions()).map((d) => d.status).sort()).toEqual(["answered", "open"]);
  });

  it.each(["stop", "close", "remove"] as const)("tries again on the next run when the %s step fails", async (step) => {
    const w = await world();
    await w.run();
    await w.answer("close");
    w.fail[step] = new Error("no luck");
    const report = await w.run();
    expect(report.notes.join("\n")).toContain("o/r#1: could not be closed all the way");
    expect(await w.registry.list()).toHaveLength(1);
    w.fail[step] = undefined;
    await w.run();
    expect(await w.registry.list()).toEqual([]);
    expect(w.gh.issue(TRACK).state).toBe("CLOSED");
    expect(w.sessions.map((s) => s.record.name)).toEqual(["m-9"]);
  });

  it("needs a new answer when a ticket opened again after a step failed", async () => {
    const w = await world();
    await w.run();
    await w.answer("close");
    w.fail.stop = new Error("no luck");
    await w.run();
    w.fail.stop = undefined;
    w.gh.issue("o/r#3").state = "OPEN";
    expect((await w.run()).notes.join("\n")).toContain("o/r#1: it stays a track here, but its issue is closed");
    w.gh.issue("o/r#3").state = "CLOSED";
    await w.run();
    expect(await w.registry.list()).toHaveLength(1);
    expect((await w.questions()).map((d) => d.status).sort()).toEqual(["open", "withdrawn"]);
  });

  it("is asked about when a ticket was closed by hand and kept its status label", async () => {
    const w = await world();
    w.gh.issue("o/r#3").labels = ["klyro:held"];
    await w.run();
    await w.answer("close");
    await w.run();
    expect(await w.registry.list()).toEqual([]);
  });

  it("is not asked about while a ticket could not be followed", async () => {
    const w = await world();
    w.gh.issue("o/r#3").labels = ["klyro:review"];
    w.fail.linked = new Error("GitHub is down");
    await w.run();
    expect(await w.questions()).toEqual([]);
    w.fail.linked = undefined;
    await w.run();
    expect(await w.questions()).toHaveLength(1);
  });

  it("does not close when a ticket was added after the run read the track", async () => {
    const w = await world();
    await w.run();
    await w.answer("close");
    // The second read of the run sees it.
    w.beforeRead.push(() => {}, () => w.addTicket("o/r#4"));
    expect((await w.run()).notes.join("\n")).toContain("o/r#1: not closed yet, it changed");
    expect(w.order).toEqual([]);
  });

  it("does not close when the manager asked something after the run read the questions", async () => {
    const w = await world();
    await w.run();
    await w.answer("close");
    w.beforeRead.push(() => {}, () => w.store.post(sampleDecision({ id: "other", track: TRACK })));
    expect((await w.run()).notes.join("\n")).toContain("o/r#1: not closed yet, it changed");
    expect(w.order).toEqual([]);
  });

  it("does not close while another question of the track is open", async () => {
    const w = await world();
    await w.run();
    await w.answer("close");
    await w.store.post(sampleDecision({ id: "other", track: TRACK }));
    expect((await w.run()).notes).toContain("o/r#1: not closed yet, other waits for your answer");
    expect(w.order).toEqual([]);
  });

  it("stays on no, and is asked about again only once new tickets are closed too", async () => {
    const w = await world();
    await w.run();
    await w.answer("keep");
    await w.run();
    await w.run();
    expect(w.order).toEqual([]);
    expect(await w.questions()).toHaveLength(1);
    w.addTicket("o/r#4");
    await w.run();
    expect(await w.questions()).toHaveLength(1);
    expect(await w.types()).toContain("ready-low");
    Object.assign(w.gh.issue("o/r#4"), DONE);
    await w.run();
    expect((await w.questions()).map((d) => d.status).sort()).toEqual(["answered", "open"]);
  });

  it("is not asked about again when the owner withdrew the question, whatever reason they give", async () => {
    const w = await world();
    await w.run();
    await w.store.withdraw((await w.questions())[0]?.posted.id ?? "", "the track's tickets changed since it was asked");
    await w.run();
    expect((await w.questions()).map((d) => d.status)).toEqual(["withdrawn"]);
  });

  it("withdraws the question, and a yes not acted on, when a ticket opens again, then asks again", async () => {
    const w = await world();
    await w.run();
    await w.answer("close");
    w.gh.issue("o/r#3").state = "OPEN";
    await w.run();
    expect(w.order).toEqual([]);
    expect((await w.questions()).map((d) => d.status)).toEqual(["withdrawn"]);
    expect((await w.questions())[0]?.withdrawn?.by).toBe("clerk");
    w.gh.issue("o/r#3").state = "CLOSED";
    await w.run();
    expect((await w.questions()).map((d) => d.status).sort()).toEqual(["open", "withdrawn"]);
    await w.answer("close");
    await w.run();
    expect(await w.registry.list()).toEqual([]);
  });

  it("is not asked about without tickets, or while a worker runs, a ticket is not done or a question is open", async () => {
    const w = await world();
    w.gh.issue(TRACK).subIssues = [];
    await w.run();
    expect(await w.questions()).toEqual([]);

    const busy = await world();
    busy.sessions.push({ ...busy.session("w-3", "worker", "o/r#3"), activity: { state: "working", since: busy.clock.now() } as never });
    await busy.run();
    expect(await busy.questions()).toEqual([]);

    const asked = await world();
    const { decision } = await asked.store.post(sampleDecision({ id: "other", track: TRACK }));
    await asked.run();
    expect(await asked.questions()).toEqual([]);
    await asked.store.withdraw(decision.posted.id, "x");
    await asked.run();
    expect(await asked.questions()).toHaveLength(1);
  });

  it("does not close while a worker still runs, though the owner said yes", async () => {
    const w = await world();
    await w.run();
    await w.answer("close");
    w.sessions.push({ ...w.session("w-3", "worker", "o/r#3"), activity: { state: "working", since: w.clock.now() } as never });
    expect((await w.run()).notes).toContain("o/r#1: not closed yet, w-3 still runs");
    expect(w.order).toEqual([]);
  });

  it("names a gate of the track's own that closing drops, and needs a signed answer", async () => {
    const w = await world({ requireSignature: "true" });
    await w.run();
    const [asked] = await w.questions();
    expect(asked?.posted.askFirst).toBe("loosen-access");
    expect(asked?.posted.evidence.map((e) => e.fact).join("\n")).toContain("Closing drops what this track sets itself: requireSignature;");
    await expect(w.answer("close")).rejects.toThrow("passkey");
    // An answer in the store with no signature is not acted on.
    await w.store.answer(asked?.posted.id ?? "", { chosen: "close", by: "cli" });
    expect((await w.run()).notes.join("\n")).toContain("is not signed");
    expect(w.order).toEqual([]);
  });

  it("asks again, naming the gate, when the track got its own after the question", async () => {
    const w = await world();
    await w.run();
    await w.answer("close");
    await w.registry.setSwitch(T, "requireSignature", "true");
    await w.run();
    await w.run();
    expect(w.order).toEqual([]);
    expect((await w.questions()).map((d) => [d.status, d.posted.askFirst]).sort()).toEqual([["open", "loosen-access"], ["withdrawn", undefined]]);
    // A second one is named too.
    await w.registry.setSwitch(T, "autoMerge", "false");
    await w.run();
    await w.run();
    const open = (await w.questions()).filter((d) => d.status === "open");
    expect(open.flatMap((d) => d.posted.evidence.map((e) => e.fact)).join("\n")).toContain("autoMerge, requireSignature;");
  });

  it("removes a track whose issue the owner closed already", async () => {
    const w = await world();
    w.gh.issue(TRACK).state = "CLOSED";
    await w.run();
    await w.answer("close");
    await w.run();
    expect(w.order).toEqual(["stop m-1", "remove"]);
  });

  it("withdraws the open question of a track that was removed by hand", async () => {
    const w = await world();
    await w.run();
    await w.registry.remove(T);
    await w.run();
    expect((await w.questions()).map((d) => d.status)).toEqual(["withdrawn"]);

    const answered = await world();
    await answered.run();
    await answered.answer("close");
    await answered.registry.remove(T);
    await answered.run();
    expect((await answered.questions()).map((d) => d.status)).toEqual(["withdrawn"]);
  });

  it("changes nothing on a dry run, and asks nothing without an inbox", async () => {
    const w = await world();
    expect((await w.run({ dryRun: true })).actions).toContain("would ask in the inbox whether to close o/r#1");
    await w.run({ inbox: false });
    expect(await w.questions()).toEqual([]);
    await w.run();
    await w.answer("close");
    expect((await w.run({ dryRun: true })).actions).toEqual(["would close o/r#1 (you answered " + (await w.questions())[0]?.posted.id + ")", "would stop m-1 (o/r#1 is finished)", "would remove o/r#1 from the tracks here"]);
    expect(w.order).toEqual([]);
    expect((await w.questions())[0]?.acted).toBeUndefined();
  });

  it("is asked about and removed by the clerk createClerk builds", async () => {
    const { gh, clock } = await world();
    const paths = await tempPaths();
    const registry = trackRegistry(paths);
    await registry.add(T, new Date(clock.now()));
    const run = fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run;
    const clerk = () => createClerk({ env: { GITHUB_TOKEN: "t" }, paths, run, github: { fetch: gh.fetch, throttle: false }, clock });
    await (await clerk()).run();
    const store = new DecisionStore({ dir: join(paths.stateDir, "decisions"), clock });
    const [asked] = await store.list();
    clock.advance(1000);
    await store.answer(asked?.posted.id ?? "", { chosen: "close", by: "page" });
    await (await clerk()).run();
    expect(await registry.list()).toEqual([]);
    expect(gh.issue(TRACK).state).toBe("CLOSED");
    expect(gh.issue(TRACK).labels).not.toContain("klyro:track");
  });

  it("gets an id from its set of tickets, whatever their order", () => {
    const AT = "2026-12-10T12:00:00.000Z";
    const track = (...refs: string[]) => ({ ref: T, tickets: refs.map((ref) => ({ ref: parseTicketRef(ref) })) }) as never;
    expect(closeQuestionId(track("o/r#2", "o/r#3"), AT)).toBe(closeQuestionId(track("o/r#3", "O/R#2"), AT));
    expect(closeQuestionId(track("o/r#2"), AT)).not.toBe(closeQuestionId(track("o/r#2", "o/r#3"), AT));
    expect(closeQuestionId(track("o/r#2"), AT)).not.toBe(closeQuestionId(track("o/r#2"), "2026-12-11T12:00:00.000Z"));
    expect(closeQuestionId(track("o/r#2"), AT)).toMatch(/^close-track-1-[0-9a-f]{10}-[0-9a-f]{12}$/);
  });
});
