/** The run that publishes a draft and goes on where it stopped (klyro-sh/klyro#1015). Only fakes of the trackers: no real GitHub or Linear. */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { draftsService } from "../src/context.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { MAX_TICKET_BODY } from "../src/drafts/issue-text.js";
import type { Draft, DraftAuthor, DraftContent, DraftTicket } from "../src/drafts/model.js";
import { type OpenedIssue, type PublishOptions, PublishStoppedError } from "../src/drafts/publish.js";
import { publishSteps } from "../src/drafts/publish-steps.js";
import { DraftsService } from "../src/drafts/service.js";
import { DraftError, DraftStore } from "../src/drafts/store.js";
import { EventBus } from "../src/events/bus.js";
import type { Runner } from "../src/exec.js";
import { formatTicketRef, parseTicketRef, type TicketRef } from "../src/refs.js";
import { createReadCache, type Trackers } from "../src/tracker/registry.js";
import { type Tracker, TicketWriteUnconfirmedError } from "../src/tracker/tracker.js";
import { DEFAULT_SWITCHES, TrackRegistry } from "../src/tracks/registry.js";
import { TrackService } from "../src/tracks/service.js";
import { FakeGitHub } from "./fake-github.js";
import { linearWorld, mapping } from "./fake-linear.js";
import { type FakeTicket, FakeTracker } from "./fake-tracker.js";
import { FakeClock, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

/** Every write of a run goes through here: the tracker's, the event log's, and those of `draft.json` and `tracks.json`. */
const gate = vi.hoisted(() => ({ through: undefined as undefined | (<T>(name: string, write: () => Promise<T>) => Promise<T>) }));
const gated = <T>(name: string, write: () => Promise<T>): Promise<T> => (gate.through === undefined ? write() : gate.through(name, write));
vi.mock("../src/fsutil.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/fsutil.js")>();
  return {
    ...real,
    writeFileAtomic: (...args: Parameters<typeof real.writeFileAtomic>) => {
      const name = ["draft.json", "tracks.json"].find((file) => args[0].endsWith(file));
      const write = () => real.writeFileAtomic(...args);
      return name === undefined || gate.through === undefined ? write() : gate.through(name, write);
    },
  };
});
beforeEach(() => {
  gate.through = undefined;
});

const ORIGIN = "http://localhost:6767";
const SESSION: DraftAuthor = { kind: "session", session: "klyro-author-1" };
const OWNER: DraftAuthor = { kind: "owner" };
const MINUTE = 60_000;
/** Each text of the draft starts with it, so that one in an error, an event or the record is found. */
const TEXT = "TEXT-5150";

let texts = 0;
const text = (): string => `${TEXT}-${(texts += 1)}`;
const ticket = (id: string, repository: string, dependsOn: string[] = [], change: Partial<DraftTicket> = {}): DraftTicket => ({
  id, repository, title: text(), problem: text(), outcome: text(), acceptance: [text()], outOfScope: [text()], covers: ["req"], dependsOn, ...change,
});
const content = (change: Partial<DraftContent> = {}): DraftContent => ({
  title: text(), objective: text(), background: text(), approach: text(), requirements: [{ id: "req", text: text() }], nonGoals: [text()], assumptions: [text()],
  repositories: ["O/r", "o/second"], references: ["o/read"],
  decisions: [{ decision: text(), reason: text(), alternatives: [{ option: text(), whyNot: text() }] }], risks: [{ risk: text(), mitigation: text() }],
  openQuestions: [{ question: text(), blocking: false }], evidence: [{ repository: "o/read", commit: "a".repeat(40), path: text(), note: text() }],
  tickets: [ticket("web", "o/second", ["store", "store"]), ticket("store", "O/r")],
  ...change,
});
/** The steps of `content()`. */
const STEPS = ["parent", "ticket store", "child store", "ticket web", "child web", "blocked web by store", "register", "event"];

const httpError = (status: number, message: string) => Object.assign(new Error(message), { name: "HttpError", status });
const OPENS = ["createTrack", "createUnlinked"] as const;
const isOpen = (name: string) => (OPENS as readonly string[]).includes(name);

/** The fake tracker, whose writes go through the gate, with hooks for one test. Its errors quote what it was sent. */
class TestTracker extends FakeTracker {
  /** Every call, by name. */
  readonly calls: string[] = [];
  /** What happens around opening an issue. */
  opening: ((open: () => Promise<{ ref: TicketRef; url: string }>, title: string, body: string) => Promise<{ ref: TicketRef; url: string }>) | undefined;
  before: ((name: string) => void | Promise<void>) | undefined;
  /** Issues that the list does not show yet. */
  hidden = false;

  private async call<T>(name: string, write: () => Promise<T>): Promise<T> {
    this.calls.push(name);
    await this.before?.(name);
    return gated(name, write);
  }
  private open(name: string, make: () => Promise<{ ref: TicketRef; url: string }>, title: string, body: string) {
    return this.call(name, () => (this.opening === undefined ? make() : this.opening(make, title, body)));
  }
  override createTrack(repo: { owner: string; repo: string }, title: string, body: string) {
    return this.open("createTrack", () => super.createTrack(repo, title, body), title, body);
  }
  override createUnlinked(repo: { owner: string; repo: string }, title: string, body: string) {
    return this.open("createUnlinked", () => super.createUnlinked(repo, title, body), title, body);
  }
  override linkTicket(track: TicketRef, sub: TicketRef) {
    return this.call("linkTicket", () => super.linkTicket(track, sub));
  }
  override addBlocker(blocked: TicketRef, by: TicketRef) {
    return this.call("addBlocker", () => super.addBlocker(blocked, by));
  }
  override markTrack(ref: TicketRef) {
    return this.call("markTrack", () => super.markTrack(ref));
  }
  override async owner() {
    this.calls.push("owner");
    await this.before?.("owner");
    return super.owner();
  }
  override async listOpenBy(repo: { owner: string; repo: string }, creator: string, since: string) {
    this.calls.push("listOpenBy");
    await this.before?.("listOpenBy");
    return this.hidden ? [] : super.listOpenBy(repo, creator, since);
  }
  all(): FakeTicket[] {
    return [...this.tickets.values()];
  }
  at(key: string): FakeTicket {
    return this.get(parseTicketRef(key));
  }
}

const lost = (title: string, body: string) => new TicketWriteUnconfirmedError(`${title} ${body}`, { cause: httpError(502, body) });
const refused = (title: string, body: string) => httpError(422, `Validation failed: ${title} ${body}`);

type Leak = "gitleaks finds one" | "gitleaks is missing" | undefined;

async function world() {
  const paths = await tempPaths();
  for (const dir of [paths.configDir, paths.stateDir]) await mkdir(dir, { recursive: true });
  const clock = new FakeClock();
  const store = new DraftStore({ stateDir: paths.stateDir, clock });
  const passkeyFile = join(paths.stateDir, "passkey.json");
  const passkeys = new PasskeyStore(passkeyFile);
  const signer = new Signer({ passkeys, clock, origin: ORIGIN });
  const mac = new SoftAuthenticator(ORIGIN);
  await signer.register(mac.register(await signer.registrationOptions()) as never);
  const set = { leak: undefined as Leak, tracker: new TestTracker(), linear: undefined as Tracker | undefined, providers: { tracker: "github", linear: null } as Record<string, unknown> };
  const run: Runner = async (_program, _args, options = {}) => {
    if (set.leak === "gitleaks is missing") return { code: 127, stdout: "", stderr: "" };
    const found = (StartLine: number) => ({ RuleID: "github-pat", File: "", StartLine });
    // Klyro's own line, the last, proves that gitleaks looked.
    return { code: 0, stdout: JSON.stringify([...(set.leak === undefined ? [] : [found(3)]), found((options.input ?? "").split("\n").length)]), stderr: "" };
  };
  const registry = new TrackRegistry(join(paths.configDir, "tracks.json"), clock);
  const bus = new EventBus({ dir: join(paths.stateDir, "events"), clock });
  /** How often the trackers were made. */
  const made = { trackers: 0 };
  const service = new DraftsService({
    store, passkeys, clock, run, stateDir: paths.stateDir,
    providers: async () => set.providers as never,
    publishing: {
      trackers: async () => {
        made.trackers += 1;
        const trackers = { github: set.tracker, linear: set.linear } as Trackers;
        return { trackers, tracks: new TrackService({ trackers, registry, cache: createReadCache(paths.cacheDir, clock), clock }) };
      },
      events: () => ({ read: (track) => bus.read(track), append: (track, events) => gated("events", () => bus.append(track, events)) }),
    },
  });
  const file = (id: string) => join(paths.stateDir, "drafts", id, "draft.json");
  const approve = async (id: string) => {
    const { hash } = await store.revision(id);
    if ((await store.get(id)).state === "draft") await store.toReview(id, { by: OWNER, hash });
    const { options, content: signed } = await service.approvalOptions(id, hash, signer);
    await service.approve(signed, mac.sign(options as { challenge: string }) as never, signer);
  };
  const drafted = async (value = content()) => (await store.create(value, { author: SESSION, summary: "first" })).draft.id;
  const approved = async (value = content()) => {
    const id = await drafted(value);
    await approve(id);
    return id;
  };
  const revise = async (id: string, value = content()) => store.revise(id, { base: (await store.get(id)).revisions.length, content: value, author: SESSION, summary: "a change" });
  const publish = (id: string, options: PublishOptions = {}) => service.publish(id, options);
  /** What a run is refused with; it holds no text of the draft, its stack and cause included. */
  const failure = async (work: Promise<unknown>): Promise<PublishStoppedError | DraftError> => {
    const error = await work.then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(DraftError);
    const { message, stack, cause } = error as Error;
    expect(cause).toBeUndefined();
    expect(`${message}${stack}`).not.toContain(TEXT);
    return error as DraftError;
  };
  const edit = async (id: string, change: (draft: Draft) => void) => {
    const draft = JSON.parse(await readFile(file(id), "utf8")) as Draft;
    change(draft);
    await writeFile(file(id), JSON.stringify(draft));
  };
  const events = async (track = "O/r#1") => bus.read(parseTicketRef(track));
  const opened = () => set.tracker.all().map((t) => formatTicketRef(t.ref));
  /** Replaces the Mac's passkey, whose approvals then count no more; the function puts it back. */
  const loseKey = async () => {
    const before = await readFile(passkeyFile);
    await rm(passkeyFile);
    return () => writeFile(passkeyFile, before);
  };
  /** Checks that each issue, link, registration and event of `content()` exists once. */
  const expectPublished = async (id: string) => {
    const { tracker } = set;
    expect(opened().sort()).toEqual(["O/r#1", "O/r#2", "o/second#1"]);
    const [parent, first, second] = [tracker.at("O/r#1"), tracker.at("O/r#2"), tracker.at("o/second#1")];
    expect(parent.marks).toEqual(["klyro:track"]);
    expect(parent.subTickets.map(formatTicketRef)).toEqual(["O/r#2", "o/second#1"]);
    expect([first.marks, second.marks]).toEqual([["klyro:new"], ["klyro:new"]]);
    expect([first.blockedBy, second.blockedBy.map(formatTicketRef)]).toEqual([[], ["O/r#2"]]);
    expect((await registry.list()).map(({ ref, switches }) => [formatTicketRef(ref), switches])).toEqual([["O/r#1", DEFAULT_SWITCHES]]);
    const told = await events();
    expect(told.map(({ type }) => type)).toEqual(["track-published"]);
    expect(told[0]?.detail).toContain(`draft ${id}, revision 1,`);
    expect(told[0]?.detail).toContain("2 tickets");
    const draft = await store.get(id);
    expect([draft.state, draft.stateBy]).toEqual(["published", { kind: "klyro" }]);
    expect(draft.publishing?.steps.map(({ name }) => name)).toEqual(STEPS);
    expect(JSON.stringify([told, draft.publishing])).not.toContain(TEXT);
  };
  return { paths, clock, store, set, registry, bus, made, service, file, approve, drafted, approved, revise, publish, failure, edit, events, opened, loseKey, expectPublished };
}
type World = Awaited<ReturnType<typeof world>>;

/** A draft whose step `ticket store` lost its answer; `landed` says whether its issue was opened. */
async function lostTicket(w: World, { landed = true } = {}) {
  const id = await w.approved();
  let first = true;
  w.set.tracker.opening = async (open, title, body) => {
    if (!body.includes("ticket store -->") || !first) return open();
    first = false;
    if (landed) await open();
    throw lost(title, body);
  };
  const error = await w.failure(w.publish(id));
  expect(error).toMatchObject({ step: "ticket store", waitMs: 2 * MINUTE });
  return id;
}
const openCalls = (w: World) => w.set.tracker.calls.filter(isOpen).length;

describe("publishing a draft", () => {
  it("opens the parent and the tickets, links them, registers the track and tells it once", async () => {
    const w = await world();
    const id = await w.approved();
    const seen: Array<[string, OpenedIssue | undefined]> = [];
    const record = await w.publish(id, { onStep: (step, issue) => void seen.push([step.name, issue]) });
    await w.expectPublished(id);
    expect(seen.map(([name]) => name)).toEqual(STEPS);
    expect(seen.map(([, issue]) => issue?.key)).toEqual(["O/r#1", "O/r#2", undefined, "o/second#1", undefined, undefined, undefined, undefined]);
    expect(record).toEqual((await w.store.get(id)).publishing);
    expect(record.target).toEqual({ tracker: "github", owner: "owner", repository: "O/r" });

    const calls = w.set.tracker.calls.length;
    w.set.leak = "gitleaks is missing";
    await w.loseKey();
    expect(await w.publish(id)).toEqual(record);
    expect(w.set.tracker.calls.length).toBe(calls);
    expect(w.made.trackers).toBe(1);
  });

  it("puts the parent in the named repository, in any letter case, and refuses another", async () => {
    const w = await world();
    const id = await w.approved();
    const before = await readFile(w.file(id));
    for (const parentRepo of ["o/read", "o/none", ""]) expect((await w.failure(w.publish(id, { parentRepo }))).message).toContain("one of the repositories the draft changes");
    expect((await readFile(w.file(id))).equals(before)).toBe(true);
    expect(w.made.trackers).toBe(0);
    expect((await w.publish(id, { parentRepo: "O/SECOND" })).target.repository).toBe("o/second");
    expect(w.set.tracker.at("o/second#1").marks).toEqual(["klyro:track"]);
  });

  it("publishes with the services of the context, through the real GitHub client", async () => {
    const w = await world();
    const id = await w.approved(content({ repositories: ["o/r"], tickets: [ticket("web", "o/r", ["store"]), ticket("store", "o/r")] }));
    await writeFile(w.paths.configFile, "{}");
    const gh = new FakeGitHub();
    const run: Runner = async (program, _args, options = {}) =>
      program === "gitleaks" ? { code: 0, stdout: JSON.stringify([{ RuleID: "github-pat", File: "", StartLine: (options.input ?? "").split("\n").length }]), stderr: "" } : { code: 127, stdout: "", stderr: "" };
    const drafts = draftsService({ env: { GITHUB_TOKEN: "t" }, paths: w.paths, clock: w.clock, run, github: { fetch: gh.fetch, throttle: false } });
    const { steps } = await drafts.publish(id);
    expect(steps.filter(({ issue }) => issue !== undefined)).toHaveLength(3);
    const parent = steps[0]?.issue?.key ?? "";
    expect((await w.registry.list()).map(({ ref }) => formatTicketRef(ref))).toEqual([parent]);
    expect((await w.events(parent)).map(({ type }) => type)).toEqual(["track-published"]);
    expect((await w.store.get(id)).state).toBe("published");
  });

  it("publishes on Linear with the same steps", async () => {
    const w = await world();
    const linear = await linearWorld();
    w.set.linear = linear.tracker;
    w.set.providers = { tracker: "linear", linear: mapping };
    const value = content({ repositories: ["Zed/App"], tickets: [ticket("web", "Zed/App", ["store"]), ticket("store", "zed/app")] });
    const id = await w.approved(value);
    const { target, steps } = await w.publish(id);
    expect(target).toEqual({ tracker: "linear", owner: "owner", team: mapping.team, repository: "Zed/App" });
    expect(steps.map(({ name }) => name)).toEqual(STEPS);
    const [parent, first, second] = [...linear.issues.values()];
    expect(linear.issues.size).toBe(3);
    expect([first?.parent?.identifier, second?.parent?.identifier]).toEqual([parent?.identifier, parent?.identifier]);
    expect(second?.inverseRelations.nodes.map(({ issue }) => issue.identifier)).toEqual([first?.identifier]);
    expect(await w.registry.list()).toHaveLength(1);
    expect((await w.store.get(id)).state).toBe("published");

    const other = await w.approved(value);
    await w.store.beginPublishing(other, { hash: (await w.store.revision(other)).hash, target: { ...target, team: "2f0c1a52-6f0b-4b7e-9a51-0d6f3c1b2a4e" } });
    await w.store.startStep(other, { step: "parent", bodyHash: "0".repeat(64) });
    const { message } = await w.failure(w.publish(other));
    expect(message).toContain(`the team was 2f0c1a52-6f0b-4b7e-9a51-0d6f3c1b2a4e and is now ${mapping.team}`);
    expect(linear.issues.size).toBe(3);
  });
});

describe("a run stopped at any write", () => {
  /** Klyro's process ended: nothing after it is written either. */
  const KILLED = new Error("killed");
  const modes = ["stopped before the write", "the write refused", "the answer lost", "stopped right after the write"] as const;

  it.each(modes)("%s: another run finishes, and everything exists once", async (mode) => {
    const names: string[] = [];
    {
      const w = await world();
      const id = await w.approved();
      gate.through = (name, write) => {
        names.push(name);
        return write();
      };
      await w.publish(id);
      gate.through = undefined;
      await w.expectPublished(id);
    }
    // The begin, each step's start and end, the move to published, and each step's own write.
    expect(names).toHaveLength(1 + 2 * STEPS.length + 1 + STEPS.length);
    expect(new Set(names)).toEqual(new Set(["draft.json", "createTrack", "createUnlinked", "linkTicket", "addBlocker", "tracks.json", "events"]));

    for (const [at, expected] of names.entries()) {
      const w = await world();
      const id = await w.approved();
      let count = 0;
      let dead = false;
      gate.through = async (name, write) => {
        if (dead) throw KILLED;
        if (count++ !== at) return write();
        expect(name).toBe(expected);
        if (mode === "stopped before the write" || mode === "stopped right after the write") dead = true;
        if (mode === "the answer lost" || mode === "stopped right after the write") await write();
        if (dead) throw KILLED;
        if (mode === "the answer lost" && isOpen(name)) throw lost(TEXT, TEXT);
        throw httpError(mode === "the answer lost" ? 500 : 422, isOpen(name) ? TEXT : "no");
      };
      const where = `${mode}, write ${at} (${expected})`;
      await w.failure(w.publish(id));
      gate.through = undefined;
      let runs = 1;
      for (; (await w.store.get(id)).state !== "published"; runs += 1) {
        expect(runs, where).toBeLessThan(4);
        await w.publish(id).catch((error: unknown) => {
          // Only a request that may still arrive stops the run again, and it says for how long.
          expect(error, where).toBeInstanceOf(PublishStoppedError);
          const { waitMs } = error as PublishStoppedError;
          expect(waitMs, `${where}: ${(error as Error).message}`).toBeGreaterThan(0);
          w.clock.advance(waitMs ?? 0);
        });
      }
      await w.expectPublished(id);
      const landed = mode === "the answer lost" || mode === "stopped right after the write";
      if (landed && isOpen(expected)) expect(runs, where).toBe(2);
    }
  }, 120_000);
});

describe("an issue that may have been opened", () => {
  it("opens nothing under two minutes after a lost answer, however long the request took, and says when to try again", async () => {
    for (const took of [0, 5 * MINUTE]) {
      const w = await world();
      const id = await w.approved();
      w.set.tracker.opening = async (_open, title, body) => {
        w.clock.advance(took);
        throw lost(title, body);
      };
      const first = await w.failure(w.publish(id));
      expect(first.message).toContain("TicketWriteUnconfirmedError, HTTP 502");
      expect(first.message).toContain("in 120 seconds");
      w.set.tracker.opening = undefined;
      w.clock.advance(MINUTE + 59_000);
      const second = await w.failure(w.publish(id));
      expect(second).toMatchObject({ step: "parent", waitMs: 1_000 });
      expect(second.message).toContain("in 1 second;");
      expect(openCalls(w)).toBe(1);
      w.clock.advance(1_000);
      await w.publish(id);
      await w.expectPublished(id);
    }
  });

  it("finds an issue that the list shows only later", async () => {
    const w = await world();
    const id = await lostTicket(w);
    w.set.tracker.hidden = true;
    w.clock.advance(MINUTE);
    expect(await w.failure(w.publish(id))).toMatchObject({ waitMs: MINUTE });
    w.set.tracker.hidden = false;
    w.clock.advance(MINUTE);
    await w.publish(id);
    await w.expectPublished(id);
  });

  it("waits after Klyro stopped five minutes into the request, then finds the issue", async () => {
    const w = await world();
    const id = await w.approved();
    let dead = false;
    gate.through = async (name, write) => {
      if (dead) throw new Error("killed");
      const done = await write();
      if (name !== "createTrack") return done;
      dead = true;
      throw new Error("killed");
    };
    await w.failure(w.publish(id));
    gate.through = undefined;
    w.clock.advance(5 * MINUTE);
    w.set.tracker.hidden = true;
    expect(await w.failure(w.publish(id))).toMatchObject({ step: "parent", waitMs: 2 * MINUTE });
    w.set.tracker.hidden = false;
    w.clock.advance(2 * MINUTE);
    await w.publish(id);
    expect(w.set.tracker.calls.filter((name) => name === "createTrack")).toHaveLength(1);
    await w.expectPublished(id);
  });

  it("opens no second issue after a clock that was three days ahead", async () => {
    const w = await world();
    const days = 3 * 24 * 60 * MINUTE;
    w.clock.advance(days);
    const id = await lostTicket(w);
    w.clock.advance(-days);
    w.set.tracker.hidden = true;
    expect(await w.failure(w.publish(id))).toMatchObject({ step: "ticket store", waitMs: 2 * MINUTE });
    w.set.tracker.hidden = false;
    w.clock.advance(2 * MINUTE);
    await w.publish(id);
    await w.expectPublished(id);
  });

  it("takes the one issue with the recorded body, whatever else names the draft and whatever the clock said", async () => {
    const beside = await world();
    const id = await lostTicket(beside);
    const note = beside.set.tracker.seed("O/r#50", { body: `about ${id}` });
    await beside.publish(id);
    expect((await beside.store.get(id)).publishing?.steps[1]?.issue?.key).toBe("O/r#2");
    expect(beside.opened()).toContain(formatTicketRef(note));

    const future = await world();
    const other = await lostTicket(future);
    await future.edit(other, (draft) => void (draft.publishing!.steps.at(-1)!.unconfirmedAt = "2030-01-01T00:00:00.000Z"));
    await future.publish(other);
    await future.expectPublished(other);
  });

  it("publishes with another repository for the parent once the tracker refused it", async () => {
    const w = await world();
    const id = await w.approved();
    w.set.tracker.opening = (_open, title, body) => Promise.reject(refused(title, body));
    const { message } = await w.failure(w.publish(id));
    expect(message).toContain("opening the issue in O/r failed (HttpError, HTTP 422), and nothing was opened");
    w.set.tracker.opening = undefined;
    expect((await w.publish(id, { parentRepo: "o/second" })).target.repository).toBe("o/second");
  });

  it("finds the first issue after a second attempt was refused", async () => {
    const w = await world();
    const id = await lostTicket(w);
    w.set.tracker.hidden = true;
    w.clock.advance(2 * MINUTE);
    w.set.tracker.opening = (_open, title, body) => Promise.reject(refused(title, body));
    expect((await w.failure(w.publish(id))).message).toContain("HTTP 422");
    w.set.tracker.opening = undefined;
    w.set.tracker.hidden = false;
    await w.publish(id);
    await w.expectPublished(id);
  });

  it("offers no other repository for the parent while an earlier attempt may have opened it", async () => {
    const w = await world();
    const id = await w.approved();
    w.set.tracker.opening = (_open, title, body) => Promise.reject(lost(title, body));
    await w.failure(w.publish(id));
    w.clock.advance(2 * MINUTE);
    w.set.tracker.opening = (_open, title, body) => Promise.reject(refused(title, body));
    const { message } = await w.failure(w.publish(id));
    expect(message).toContain("this attempt opened nothing, but an earlier one may have");
    expect(message).not.toContain("another repository");
    expect((await w.failure(w.publish(id, { parentRepo: "o/second" }))).message).toContain("was O/r and is now o/second");
    w.set.tracker.opening = undefined;
    // The refused attempt left no time to wait from, so the next run starts one.
    expect(await w.failure(w.publish(id))).toMatchObject({ step: "parent", waitMs: 2 * MINUTE });
    w.clock.advance(2 * MINUTE);
    await w.publish(id);
    await w.expectPublished(id);
  });

  it("stops, opens nothing and names what it found when it cannot tell", async () => {
    const marker = (id: string) => `<!-- klyro:draft ${id} ticket store -->`;
    const cases: ReadonlyArray<readonly [string, (w: World, id: string) => void, readonly string[]]> = [
      ["another body", (w, id) => void w.set.tracker.seed("O/r#50", { body: `${marker(id)}\n\nother` }), ["O/r#50", "Close O/r#50,"]],
      ["two of them", (w, id) => void (w.set.tracker.seed("O/r#50", { body: `${marker(id)}\n\nother` }), w.set.tracker.seed("O/r#51", { body: marker(id) })), ["O/r#50, O/r#51", "Close O/r#50, O/r#51,"]],
      ["a changed first line", (w, id) => void w.set.tracker.seed("O/r#50", { body: `> ${marker(id)}\n\nother` }), ["O/r#50"]],
      ["a failed list", (w) => void (w.set.tracker.before = (name) => { if (name === "listOpenBy") throw httpError(503, TEXT); }), ["O/r could not be read (HttpError, HTTP 503)"]],
    ];
    for (const [what, plant, said] of cases) {
      const w = await world();
      const id = await lostTicket(w, { landed: false });
      plant(w, id);
      w.clock.advance(2 * MINUTE);
      const before = openCalls(w);
      const error = await w.failure(w.publish(id));
      expect(error, what).toMatchObject({ step: "ticket store" });
      for (const part of [...said, "Issues opened so far: O/r#1."]) expect(error.message, what).toContain(part);
      expect(openCalls(w), what).toBe(before);
    }
  });

  it("names the one to keep when the right issue has a double, and goes on once the double is closed", async () => {
    const w = await world();
    const id = await lostTicket(w);
    const double = w.set.tracker.seed("O/r#50", { body: w.set.tracker.at("O/r#2").body });
    expect((await w.failure(w.publish(id))).message).toContain("Close O/r#50 and keep O/r#2");
    await w.set.tracker.closeTicket(double);
    await w.publish(id);
    expect((await w.store.get(id)).publishing?.steps[1]?.issue?.key).toBe("O/r#2");
  });

  it("does not count an issue that another login opened", async () => {
    const w = await world();
    const id = await lostTicket(w, { landed: false });
    w.set.tracker.seed("O/r#50", { body: `<!-- klyro:draft ${id} ticket store -->\n\nother`, author: "mallory" });
    w.clock.advance(2 * MINUTE);
    await w.publish(id);
    expect((await w.store.get(id)).publishing?.steps[1]?.issue?.key).toBe("O/r#51");
  });
});

describe("what a run checks before it writes", () => {
  it("stops before the first call for an approval that is unsigned, foreign, outdated or without its passkey", async () => {
    const cases: ReadonlyArray<readonly [string, (w: World, id: string) => Promise<unknown>]> = [
      ["unsigned", (w, id) => w.edit(id, (draft) => void (draft.approvals[0]!.signature.assertion = {}))],
      ["foreign", async (w, id) => {
        const other = await w.approved();
        const { signature } = (await w.store.get(other)).approvals[0]!;
        await w.edit(id, (draft) => void (draft.approvals[0]!.signature = signature));
      }],
      ["outdated", (w, id) => w.revise(id)],
      ["no passkey", (w) => w.loseKey()],
    ];
    for (const [what, spoil] of cases) {
      const w = await world();
      const id = await w.approved();
      await spoil(w, id);
      expect((await w.failure(w.publish(id))).message, what).toContain("cannot be published");
      expect(w.made.trackers, what).toBe(0);
      expect((await w.store.get(id)).publishing, what).toBeUndefined();
    }
  });

  it("stops before the next step when the passkey is removed, and goes on after the same revision is approved again", async () => {
    const w = await world();
    const id = await w.approved();
    let back: (() => Promise<void>) | undefined;
    w.set.tracker.before = async (name) => {
      if (name === "linkTicket" && back === undefined) back = await w.loseKey();
    };
    const error = await w.failure(w.publish(id));
    expect(error).toMatchObject({ step: "ticket web" });
    expect(error.message).toContain("Approve the same revision again");
    expect(w.opened()).toEqual(["O/r#1", "O/r#2"]);
    expect((await w.failure(w.publish(id))).message).toContain("does not verify");
    // Another signature of the owner's over the same revision: the old one is spoiled for good.
    await back?.();
    await w.edit(id, (draft) => void (draft.approvals[0]!.signature.assertion = {}));
    await w.approve(id);
    await w.publish(id);
    await w.expectPublished(id);
  });

  it("sends nothing for a revision written after the check of the approval, approved again or not", async () => {
    for (const again of [false, true]) {
      const w = await world();
      const id = await w.approved();
      w.set.tracker.before = async (name) => {
        if (name !== "owner") return;
        await w.revise(id);
        if (again) await w.approve(id);
      };
      await w.failure(w.publish(id));
      expect(w.set.tracker.calls).toEqual(["owner"]);
      expect((await w.store.get(id)).publishing).toBeUndefined();
    }
  });

  it("stops for a revision written between the begin and the first step", async () => {
    const w = await world();
    const id = await w.approved();
    const begin = w.store.beginPublishing.bind(w.store);
    vi.spyOn(w.store, "beginPublishing").mockImplementation(async (...input) => {
      const begun = await begin(...input);
      await w.revise(id);
      await w.approve(id);
      return begun;
    });
    expect((await w.failure(w.publish(id))).message).toContain("the approval is now for another revision");
    expect(w.set.tracker.calls).toEqual(["owner"]);
    expect((await w.store.get(id)).publishing).toBeUndefined();
  });

  it("stops a first and a resumed run for a secret, a missing gitleaks and a body over its limit", async () => {
    // Each hidden character goes out as an escape of six.
    const long = content({ tickets: [ticket("store", "O/r", [], { problem: `${TEXT}${"\u200b".repeat(7_800)}` })] });
    const cases: ReadonlyArray<readonly [string, DraftContent, Leak, string]> = [
      ["secret", content(), "gitleaks finds one", "what looks like a secret"],
      ["missing", content(), "gitleaks is missing", "gitleaks is not installed"],
      ["too long", long, undefined, `may be ${MAX_TICKET_BODY}`],
    ];
    for (const [what, value, leak, said] of cases) {
      const w = await world();
      const id = await w.approved(value);
      w.set.leak = leak;
      const before = await readFile(w.file(id));
      expect((await w.failure(w.publish(id))).message, what).toContain(said);
      expect((await readFile(w.file(id))).equals(before), what).toBe(true);
      expect(w.made.trackers, what).toBe(0);

      const { hash } = await w.store.revision(id);
      const resumed = await w.approved(value);
      await w.store.beginPublishing(resumed, { hash: (await w.store.revision(resumed)).hash, target: { tracker: "github", owner: "owner", repository: "O/r" } });
      await w.store.startStep(resumed, { step: "parent", bodyHash: hash });
      expect((await w.failure(w.publish(resumed))).message, what).toContain(said);
      expect(w.made.trackers, what).toBe(0);
      expect((await w.revise(id)).created, what).toBe(true);
    }
  });

  it("names each difference to what publishing began with, and sends nothing", async () => {
    const w = await world();
    const id = await lostTicket(w);
    const before = w.set.tracker;
    const writes = openCalls(w);
    expect((await w.failure(w.publish(id, { parentRepo: "o/second" }))).message).toContain("the parent's repository was O/r and is now o/second");
    w.set.tracker = new TestTracker({ owner: "somebody" });
    expect((await w.failure(w.publish(id))).message).toContain("the signed-in owner was owner and is now somebody");
    expect(w.set.tracker.calls).toEqual(["owner"]);
    const linear = await linearWorld();
    w.set.linear = linear.tracker;
    w.set.providers = { tracker: "linear", linear: mapping };
    expect((await w.failure(w.publish(id))).message).toContain("the tracker was github and is now linear");
    expect(linear.issues.size).toBe(0);
    linear.tracker.owner = () => Promise.reject(new Error("no key"));
    expect((await w.failure(w.publish(id))).message).toContain("the tracker was github and is now linear");
    expect(openCalls({ ...w, set: { ...w.set, tracker: before } })).toBe(writes);
    await expect(w.revise(id)).rejects.toThrow("takes no new revision");
  });

  it("resumes in the recorded repository when none is named", async () => {
    const w = await world();
    const id = await w.approved();
    w.set.tracker.before = (name) => {
      if (name === "linkTicket") throw httpError(500, "down");
    };
    expect((await w.failure(w.publish(id, { parentRepo: "o/second" }))).message).toContain("down");
    w.set.tracker.before = undefined;
    expect((await w.publish(id)).target.repository).toBe("o/second");
  });

  it("stops when a ticket is under another parent", async () => {
    const w = await world();
    const id = await w.approved();
    const other = w.set.tracker.seed("O/r#90");
    w.set.tracker.opening = async (open, _title, body) => {
      const made = await open();
      if (body.includes("ticket store -->")) await FakeTracker.prototype.linkTicket.call(w.set.tracker, other, made.ref);
      return made;
    };
    const error = await w.failure(w.publish(id));
    expect(error).toMatchObject({ step: "child store" });
    expect(error.message).toContain("is under O/r#90 already");
    expect(w.set.tracker.calls).not.toContain("linkTicket");
  });
});

describe("a run that ends another way", () => {
  it("needs no tracker, gitleaks or same settings once the track is registered", async () => {
    const w = await world();
    const id = await w.approved();
    gate.through = (name, write) => (name === "events" ? Promise.reject(new Error("disk full")) : write());
    expect(await w.failure(w.publish(id))).toMatchObject({ step: "event" });
    gate.through = undefined;
    w.set.leak = "gitleaks is missing";
    w.set.providers = { tracker: "linear", linear: null };
    const calls = w.set.tracker.calls.length;
    await w.publish(id);
    expect([w.made.trackers, w.set.tracker.calls.length]).toEqual([1, calls]);
    await w.expectPublished(id);
  });

  it("stops before the next step after an abandon, and records what the request under way opened", async () => {
    for (const during of ["linkTicket", "createUnlinked"]) {
      const w = await world();
      const id = await w.approved();
      w.set.tracker.before = async (name) => {
        if (name === during && (await w.store.get(id)).state !== "abandoned") await w.store.abandon(id, { by: OWNER });
      };
      expect((await w.failure(w.publish(id))).message, during).toContain("the draft was abandoned");
      const { state, publishing } = await w.store.get(id);
      expect(state).toBe("abandoned");
      expect(publishing?.steps.at(-1)).toMatchObject({ name: during === "linkTicket" ? "child store" : "ticket store", doneAt: expect.any(String) });
      expect(publishing?.steps[1]?.issue?.key).toBe("O/r#2");
      expect(await w.registry.list()).toEqual([]);
      expect((await w.failure(w.publish(id))).message).toBe(`draft ${id} is abandoned and cannot be published`);
    }
  });

  it("says that the track may be registered when the abandon came during the registration", async () => {
    const w = await world();
    const id = await w.approved();
    gate.through = async (name, write) => {
      if (name === "tracks.json") await w.store.abandon(id, { by: OWNER });
      return write();
    };
    const error = await w.failure(w.publish(id));
    expect(error).toMatchObject({ step: "event" });
    expect(error.message).toContain("`klyro track remove` takes it away");
    expect(await w.registry.list()).toHaveLength(1);
  });

  it("names the issue that may exist when an abandoned draft has a step without an end", async () => {
    const w = await world();
    const id = await lostTicket(w);
    await w.store.abandon(id, { by: OWNER });
    const { message } = await w.failure(w.publish(id));
    for (const part of ['"ticket store"', "look in O/r ", `<!-- klyro:draft ${id} ticket store -->`]) expect(message).toContain(part);
  });

  it("refuses a second run beside the first, and takes over the lock of a dead process", async () => {
    const w = await world();
    const id = await w.approved();
    let second: Promise<DraftError> | undefined;
    w.set.tracker.before = async (name) => {
      if (name === "createTrack") await (second ??= w.failure(w.publish(id)));
    };
    await w.publish(id);
    expect((await second)?.message).toBe(`another run is publishing draft ${id} now; wait until it ends`);
    await w.expectPublished(id);

    const dead = await world();
    const other = await dead.approved();
    await writeFile(join(dead.file(other), "..", "publish.lock"), "999999999\n");
    await dead.publish(other);
    await dead.expectPublished(other);
  });
});

describe("the plan of publishing", () => {
  const files = async (dir: string) => {
    const entries = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
    return Promise.all(entries.map(async (path) => [path, await readFile(path, "utf8")]));
  };

  it("gives exactly what a run sends, calls no tracker and changes no file", async () => {
    const w = await world();
    const value = content();
    const id = await w.approved(value);
    const before = await files(w.paths.stateDir);
    const plan = await w.service.publishPlan(id);
    expect(await files(w.paths.stateDir)).toEqual(before);
    expect(w.made.trackers).toBe(0);
    expect(plan.steps.map(({ name, done }) => [name, done])).toEqual(STEPS.map((name) => [name, false]));
    expect(plan.links).toEqual(publishSteps(value).filter(({ kind }) => kind === "child" || kind === "blocked"));
    expect(plan.issues.map(({ repository }) => repository)).toEqual(["O/r", "O/r", "o/second"]);
    await w.publish(id);
    expect(plan.issues.map(({ title, body }) => [title, body])).toEqual(w.set.tracker.all().map(({ title, body }) => [title, body]));
    expect((await w.service.publishPlan(id, { parentRepo: "o/r" })).steps.map(({ done, issue }) => [done, issue?.key])).toEqual([[true, "O/r#1"], [true, "O/r#2"], [true, undefined], [true, "o/second#1"], ...Array(4).fill([true, undefined])]);
    expect((await w.failure(w.service.publishPlan(id, { parentRepo: "o/second" }))).message).toContain("was O/r and is now o/second");
  });

  it("works in each state, and marks a body over its limit", async () => {
    const w = await world();
    const long = content({ title: `${TEXT}${"\u200b".repeat(60)}`, tickets: [ticket("store", "O/r", [], { problem: `${TEXT}${"\u200b".repeat(7_800)}` })] });
    const id = await w.drafted(long);
    const plan = async () => {
      const { state, revision, issues } = await w.service.publishPlan(id);
      expect(issues.map(({ titleTooLong, bodyTooLong }) => [titleTooLong, bodyTooLong])).toEqual([[true, false], [false, true]]);
      expect(revision).toEqual({ number: 1, hash: (await w.store.revision(id, 1)).hash });
      return state;
    };
    expect(await plan()).toBe("draft");
    await w.store.toReview(id, { by: OWNER, hash: (await w.store.revision(id)).hash });
    expect(await plan()).toBe("in-review");
    await w.approve(id);
    expect(await plan()).toBe("approved");
    await w.store.abandon(id, { by: OWNER });
    expect(await plan()).toBe("abandoned");
  });

  it("shows the recorded revision once there is a record", async () => {
    const w = await world();
    const id = await lostTicket(w);
    const { revision, steps } = await w.service.publishPlan(id);
    expect(revision.number).toBe(1);
    expect(steps.filter(({ done }) => done).map(({ name }) => name)).toEqual(["parent"]);
  });

  it("asks for the draft's checks when the content cannot be published", async () => {
    const cases: ReadonlyArray<Partial<DraftContent>> = [
      { repositories: [], tickets: [] },
      { tickets: [ticket("a", "O/r", ["b"]), ticket("b", "O/r", ["a"])] },
      { tickets: [ticket("a", "O/r"), ticket("a", "O/r")] },
      { tickets: [ticket("a", "O/r", ["b"])] },
    ];
    const w = await world();
    for (const change of cases) expect((await w.failure(w.service.publishPlan(await w.drafted(content(change))))).message).toContain("Run the draft's checks first");
  });
});
