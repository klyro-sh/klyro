/** The record of a publishing run: the ordered steps, and the store's methods that write them (klyro-sh/klyro#1032). */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "vite";
import { describe, expect, it } from "vitest";
import { PasskeyStore } from "../src/decisions/passkey.js";
import { issueTexts } from "../src/drafts/issue-text.js";
import { type Draft, type DraftAuthor, type DraftContent, type DraftState, type DraftTicket, opensIssue, type PublishTarget, stepKind } from "../src/drafts/model.js";
import { publishSteps } from "../src/drafts/publish-steps.js";
import { DraftsService } from "../src/drafts/service.js";
import { DraftDamagedError, DraftError, DraftIdError, DraftNotFoundError, DraftStore } from "../src/drafts/store.js";
import { FakeClock, tempDir } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const OWNER: DraftAuthor = { kind: "owner" };
const SESSION: DraftAuthor = { kind: "session", session: "klyro-author-1" };
const TARGET: PublishTarget = { tracker: "github", owner: "olive", repository: "O/r" };
const TEAM = "2f0c1a52-6f0b-4b7e-9a51-0d6f3c1b2a4e";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const BODY = sha("a body");
const OTHER = sha("another body");

const ticket = (id: string, dependsOn: string[] = [], change: Partial<DraftTicket> = {}): DraftTicket => ({
  id, repository: "O/r", title: "T", problem: "", outcome: "", acceptance: [], outOfScope: [], covers: [], dependsOn, ...change,
});
const content = (change: Partial<DraftContent> = {}): DraftContent => ({
  title: "A track", objective: "", background: "", approach: "", requirements: [], nonGoals: [], assumptions: [], repositories: ["O/r", "o/second"], references: ["o/read"], decisions: [], risks: [], openQuestions: [], evidence: [],
  tickets: [ticket("b", ["a"]), ticket("a")],
  ...change,
});
/** The steps of `content()`. */
const NAMES = ["parent", "ticket a", "child a", "ticket b", "child b", "blocked b by a", "register", "event"];

const names = (tickets: DraftTicket[]) => publishSteps({ tickets }).map((step) => step.name);
const issueOf = (n: number) => ({ key: `O/r#${n}`, url: `https://github.com/O/r/issues/${n}` });
const opens = (name: string) => opensIssue(stepKind(name));

async function world() {
  const stateDir = await tempDir();
  const clock = new FakeClock();
  const store = new DraftStore({ stateDir, clock });
  const file = (id: string) => join(stateDir, "drafts", id, "draft.json");
  const now = () => new Date(clock.now()).toISOString();
  /** Approves the newest revision; the store does not verify the signature. */
  const approve = async (id: string) => {
    const draft = await store.get(id);
    const { number, hash } = draft.revisions.at(-1)!;
    if (draft.state === "draft") await store.toReview(id, { by: OWNER, hash });
    const { state, approvals, returns } = await store.get(id);
    await store.approve(id, { approval: { revision: number, hash, at: now(), signature: { credentialId: "c", nonce: "n", assertion: {} } }, seen: { state, approvals: approvals.length, returns: returns.length } });
    return hash;
  };
  const approved = async (value = content()) => {
    const { draft } = await store.create(value, { author: SESSION, summary: "first" });
    return { id: draft.id, hash: await approve(draft.id) };
  };
  const begun = async (value = content(), target = TARGET) => {
    const made = await approved(value);
    await store.beginPublishing(made.id, { hash: made.hash, target });
    return made;
  };
  const start = (id: string, step: string, bodyHash = BODY) => store.startStep(id, { step, ...(opens(step) ? { bodyHash } : {}) });
  const finish = (id: string, step: string, n = 1) => store.finishStep(id, { step, ...(opens(step) ? { issue: issueOf(n) } : {}) });
  /** Takes the steps of `content()` until `last` is done. */
  const until = async (id: string, last: string) => {
    for (const name of NAMES.slice(0, NAMES.indexOf(last) + 1)) {
      await start(id, name);
      await finish(id, name);
    }
  };
  const revise = async (id: string, title = "another title") => {
    const { revisions } = await store.get(id);
    return store.revise(id, { base: revisions.length, content: content({ title }), author: SESSION, summary: "a change" });
  };
  const steps = async (id: string) => (await store.get(id)).publishing?.steps;
  const edit = async (id: string, change: (draft: Draft) => void) => {
    const draft = JSON.parse(await readFile(file(id), "utf8")) as Draft;
    change(draft);
    await writeFile(file(id), JSON.stringify(draft));
  };
  /** What `work` is refused with: a DraftError that names the draft, with `draft.json` as it was. */
  const refusal = async (id: string, work: () => Promise<unknown>): Promise<string> => {
    const before = await readFile(file(id));
    const error = await work().then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(DraftError);
    expect((await readFile(file(id))).equals(before)).toBe(true);
    expect((error as Error).message).toContain(id);
    return (error as Error).message;
  };
  return { stateDir, clock, store, file, now, approve, approved, begun, start, finish, until, revise, steps, edit, refusal };
}
type World = Awaited<ReturnType<typeof world>>;

const plantState = (w: World, id: string, state: DraftState) => w.edit(id, (d) => void (d.state = state));

describe("publishSteps", () => {
  it("puts each ticket after those it depends on, else in the draft's order, and names each step once", () => {
    const tickets = [ticket("e", ["d", "b", "d"]), ticket("d", ["c"]), ticket("c"), ticket("b", ["a"]), ticket("a")];
    const expected = [
      "parent",
      "ticket c", "child c", "ticket d", "child d", "ticket a", "child a", "ticket b", "child b", "ticket e", "child e",
      "blocked d by c", "blocked b by a", "blocked e by d", "blocked e by b",
      "register",
      "event",
    ];
    expect(names(tickets)).toEqual(expected);
    expect(new Set(expected).size).toBe(expected.length);
    expect(publishSteps({ tickets })).toEqual(publishSteps({ tickets: structuredClone(tickets) }));
    expect(names([ticket("z"), ticket("a"), ticket("m")]).filter((name) => name.startsWith("ticket"))).toEqual(["ticket z", "ticket a", "ticket m"]);
    expect(names([])).toEqual(["parent", "register", "event"]);
  });

  it("says of each step what it is, by its name too", () => {
    const steps = publishSteps(content());
    expect(steps.map((step) => step.kind)).toEqual(steps.map((step) => stepKind(step.name)));
    expect(steps).toContainEqual({ kind: "blocked", name: "blocked b by a", ticket: "b", by: "a" });
    expect(steps).toContainEqual({ kind: "child", name: "child a", ticket: "a" });
    for (const name of ["", "Parent", "parent ", "parent a", "ticket", "ticket A", "ticket a b", "blocked a", "blocked a by", "blocked a by B", "event\n", `ticket ${"a".repeat(41)}`]) expect(stepKind(name), name).toBeUndefined();
    expect(stepKind(`ticket ${"a".repeat(40)}`)).toBe("ticket");
  });

  it("throws for a circle, a repeated id and an unknown one, without naming them", () => {
    const cases: ReadonlyArray<readonly [DraftTicket[], string]> = [
      [[ticket("one", ["two"]), ticket("two", ["three"]), ticket("three", ["one"])], "some tickets wait for each other"],
      [[ticket("one", ["one"])], "some tickets wait for each other"],
      [[ticket("one"), ticket("one")], "two tickets share an id"],
      [[ticket("one", ["two"])], "a ticket depends on one that the draft does not have"],
    ];
    for (const [tickets, message] of cases) expect(() => publishSteps({ tickets })).toThrow(new Error(message));
  });
});

describe("a publishing run", () => {
  it("goes step by step to published, by Klyro, and at each point refuses every other step, publish and a revision", async () => {
    const w = await world();
    const { id, hash } = await w.approved();
    const began = w.now();
    const { publishing } = await w.store.beginPublishing(id, { hash, target: TARGET });
    expect(publishing).toEqual({ revision: 1, hash, at: began, target: TARGET, steps: [] });
    const others = async (next: string | undefined) => {
      for (const name of [...NAMES, "ticket nowhere", "nothing"]) if (name !== next) await w.refusal(id, () => w.start(id, name));
      await w.refusal(id, () => w.store.publish(id));
    };
    const texts = issueTexts(await w.store.revision(id));
    for (const [i, name] of NAMES.entries()) {
      await others(name);
      w.clock.advance(1_000);
      const started = w.now();
      await w.start(id, name, sha(name));
      await others(name);
      expect(await w.refusal(id, () => w.revise(id))).toContain("has begun, so it takes no new revision");
      expect(await w.refusal(id, () => w.store.beginPublishing(id, { hash, target: TARGET }))).toContain("has begun already");
      w.clock.advance(1_000);
      await w.finish(id, name, i + 1);
      const section = texts.tickets.find((t) => name === `ticket ${t.id}`)?.sectionHash;
      expect((await w.steps(id))?.at(-1)).toEqual({
        name, startedAt: started, attemptedAt: started, attempts: 1, doneAt: w.now(),
        ...(opens(name) ? { bodyHash: sha(name), issue: issueOf(i + 1) } : {}),
        ...(section === undefined ? {} : { sectionHash: section }),
      });
      // A step that is done is not under way any more.
      for (const work of [() => w.finish(id, name), () => w.store.stepUnconfirmed(id, { step: name }), () => w.store.stepRefused(id, { step: name })]) expect(await w.refusal(id, work)).toContain("is not under way");
      await w.refusal(id, () => w.revise(id));
      if (i < NAMES.length - 1) await others(NAMES[i + 1]);
    }
    for (const name of NAMES) expect(await w.refusal(id, () => w.start(id, name))).toContain("every step of publishing");
    w.clock.advance(1_000);
    const before = await w.store.get(id);
    const published = await w.store.publish(id);
    expect(published).toEqual({ ...before, state: "published", stateAt: w.now(), stateBy: { kind: "klyro" } });
    expect((await w.steps(id))?.map((step) => step.name)).toEqual(NAMES);
    expect(await new DraftStore({ stateDir: w.stateDir, clock: w.clock }).get(id)).toEqual(published);
    for (const work of [() => w.store.publish(id), () => w.revise(id), () => w.store.abandon(id, { by: OWNER }), () => w.start(id, "event"), () => w.finish(id, "event")]) await w.refusal(id, work);
  });

  it("is not finished with a step that never began, or one begun and not done", async () => {
    const w = await world();
    const { id } = await w.begun();
    expect(await w.refusal(id, () => w.store.publish(id))).toContain("0 of 8 steps are done");
    await w.until(id, "register");
    expect(await w.refusal(id, () => w.store.publish(id))).toContain("7 of 8 steps are done");
    await w.start(id, "event");
    expect(await w.refusal(id, () => w.store.publish(id))).toContain("7 of 8 steps are done");
    const other = await w.approved();
    expect(await w.refusal(other.id, () => w.store.publish(other.id))).toContain("has not begun");
    expect(await w.refusal(other.id, () => w.start(other.id, "parent"))).toContain("has not begun");
  });
});

describe("beginPublishing", () => {
  it("is refused in every state but approved", async () => {
    const w = await world();
    for (const state of ["draft", "in-review", "published", "abandoned"] as const) {
      const { id, hash } = await w.approved();
      await plantState(w, id, state);
      expect(await w.refusal(id, () => w.store.beginPublishing(id, { hash, target: TARGET }))).toContain(`is ${state}, and only an approved one`);
    }
  });

  it("is refused for a hash other than the newest revision's or the last approval's", async () => {
    const w = await world();
    const { id, hash } = await w.approved();
    for (const wrong of [OTHER, "", hash.toUpperCase()]) expect(await w.refusal(id, () => w.store.beginPublishing(id, { hash: wrong, target: TARGET }))).toContain("not the newest revision");
    await w.revise(id);
    // A revision that nobody approved, in a draft that says it is approved.
    await plantState(w, id, "approved");
    expect(await w.refusal(id, () => w.store.beginPublishing(id, { hash, target: TARGET }))).toContain("not the newest revision");
    const newest = (await w.store.revision(id)).hash;
    expect(await w.refusal(id, () => w.store.beginPublishing(id, { hash: newest, target: TARGET }))).toContain("the last approval");
    await w.edit(id, (d) => void (d.approvals = []));
    expect(await w.refusal(id, () => w.store.beginPublishing(id, { hash: newest, target: TARGET }))).toContain("the last approval");
  });

  it("takes only a repository the draft changes, in any letter case, and keeps the draft's spelling", async () => {
    const w = await world();
    const { id, hash } = await w.approved();
    for (const repository of ["o/other", "o/read", "O/r2"]) expect(await w.refusal(id, () => w.store.beginPublishing(id, { hash, target: { ...TARGET, repository } }))).toContain("one of the repositories the draft changes");
    const draft = await w.store.beginPublishing(id, { hash, target: { ...TARGET, repository: "o/R" } });
    expect(draft.publishing?.target).toEqual(TARGET);
    expect(await w.store.get(id)).toEqual(draft);
    // With no step on record, it may begin again.
    const again = await w.store.beginPublishing(id, { hash, target: { tracker: "linear", owner: "user-1", team: TEAM, repository: "O/SECOND" } });
    expect(again.publishing?.target).toEqual({ tracker: "linear", owner: "user-1", team: TEAM, repository: "o/second" });
  });

  it("refuses a target it could not read back, and a content that has no order of steps", async () => {
    const w = await world();
    const { id, hash } = await w.approved();
    const targets = [{ ...TARGET, tracker: "jira" }, { ...TARGET, owner: "" }, { ...TARGET, owner: "a\nb" }, { ...TARGET, team: TEAM }, { ...TARGET, tracker: "linear" }, { ...TARGET, tracker: "linear", team: "ENG" }, { ...TARGET, repository: "r" }];
    for (const target of targets) expect(await w.refusal(id, () => w.store.beginPublishing(id, { hash, target: target as PublishTarget }))).toContain("target");
    const circle = await w.approved(content({ tickets: [ticket("a", ["b"]), ticket("b", ["a"])] }));
    expect(await w.refusal(circle.id, () => w.store.beginPublishing(circle.id, { hash: circle.hash, target: TARGET }))).toContain("some tickets wait for each other");
  });
});

describe("the attempts of a step", () => {
  it("are counted, with the first and the latest time, and always send the same body", async () => {
    const w = await world();
    const { id } = await w.begun();
    const first = w.now();
    await w.start(id, "parent");
    w.clock.advance(5_000);
    expect(await w.refusal(id, () => w.start(id, "parent", OTHER))).toContain("not the one Klyro sent before");
    await w.start(id, "parent");
    expect(await w.steps(id)).toEqual([{ name: "parent", startedAt: first, attemptedAt: w.now(), attempts: 2, bodyHash: BODY }]);
    await w.finish(id, "parent");
    await w.start(id, "ticket a");
    expect(await w.refusal(id, () => w.start(id, "ticket a", OTHER))).toContain("not the one Klyro sent before");
    await w.finish(id, "ticket a", 2);
    await w.start(id, "child a");
    await w.start(id, "child a");
    expect((await w.steps(id))?.at(-1)).toMatchObject({ name: "child a", attempts: 2 });
  });

  it("ask for a body and an issue exactly where the step opens one, on the draft's tracker", async () => {
    const w = await world();
    const { id } = await w.begun();
    await w.refusal(id, () => w.store.startStep(id, { step: "parent" }));
    await w.refusal(id, () => w.store.startStep(id, { step: "parent", bodyHash: "short" }));
    await w.start(id, "parent");
    await w.refusal(id, () => w.store.finishStep(id, { step: "parent" }));
    for (const issue of [{ ...issueOf(1), key: "not a ticket" }, { ...issueOf(1), key: "https://github.com/O/r/issues/1" }, { ...issueOf(1), url: "http://github.com/x" }, { ...issueOf(1), url: "https://github.com/a\nb" }]) {
      expect(await w.refusal(id, () => w.store.finishStep(id, { step: "parent", issue }))).toContain("issue.");
    }
    expect(await w.refusal(id, () => w.store.finishStep(id, { step: "parent", issue: { key: "linear:acme:o/r:ENG-1", url: "https://linear.app/x" } }))).toContain("not on the tracker");
    await w.finish(id, "parent");
    await w.start(id, "ticket a");
    await w.finish(id, "ticket a");
    await w.refusal(id, () => w.store.startStep(id, { step: "child a", bodyHash: BODY }));
    await w.start(id, "child a");
    await w.refusal(id, () => w.store.finishStep(id, { step: "child a", issue: issueOf(3) }));
    expect(await w.refusal(id, () => w.store.stepUnconfirmed(id, { step: "child a" }))).toContain("opens no issue");
  });

  it("leave the record when the first opened nothing, and stay after an earlier one", async () => {
    const w = await world();
    const { id, hash } = await w.begun();
    await w.start(id, "parent");
    expect((await w.store.stepRefused(id, { step: "parent" })).publishing?.steps).toEqual([]);
    // The body may be another one now: the first was never opened.
    await w.start(id, "parent", OTHER);
    await w.start(id, "parent", OTHER);
    const twice = await w.store.get(id);
    expect(await w.store.stepRefused(id, { step: "parent" })).toEqual(twice);
    expect(await w.store.get(id)).toEqual(twice);
    await w.refusal(id, () => w.store.beginPublishing(id, { hash, target: TARGET }));
    await w.finish(id, "parent");
    await w.start(id, "ticket a");
    await w.store.stepRefused(id, { step: "ticket a" });
    expect((await w.steps(id))?.map((step) => step.name)).toEqual(["parent"]);
    await w.refusal(id, () => w.revise(id));
  });

  it("let the draft begin elsewhere or take a revision when the parent's first was refused", async () => {
    const w = await world();
    const { id, hash } = await w.begun();
    await w.start(id, "parent");
    await w.store.stepRefused(id, { step: "parent" });
    const { publishing } = await w.store.beginPublishing(id, { hash, target: { ...TARGET, repository: "o/second" } });
    expect(publishing).toMatchObject({ target: { repository: "o/second" }, steps: [] });
    const { draft } = await w.revise(id);
    expect(draft.state).toBe("draft");
    expect(draft).not.toHaveProperty("publishing");
    expect(JSON.parse(await readFile(w.file(id), "utf8"))).not.toHaveProperty("publishing");
    const next = await w.approve(id);
    expect((await w.store.beginPublishing(id, { hash: next, target: TARGET })).publishing).toMatchObject({ revision: 2, hash: next });
  });

  it("are marked as unconfirmed at the clock's time, until the next one", async () => {
    const w = await world();
    const { id } = await w.begun();
    await w.start(id, "parent");
    const before = await w.store.get(id);
    w.clock.advance(90_000);
    const marked = await w.store.stepUnconfirmed(id, { step: "parent" });
    const [step] = before.publishing!.steps;
    expect(marked).toEqual({ ...before, publishing: { ...before.publishing, steps: [{ ...step, unconfirmedAt: w.now() }] } });
    expect(await w.store.get(id)).toEqual(marked);
    w.clock.advance(1_000);
    await w.start(id, "parent");
    expect(await w.steps(id)).toEqual([{ ...step, attemptedAt: w.now(), attempts: 2 }]);
  });
});

describe("abandoning a draft that is being published", () => {
  it("still records what the step under way did, and nothing else", async () => {
    const outcomes: ReadonlyArray<(w: World, id: string) => Promise<Draft>> = [
      (w, id) => w.finish(id, "parent"),
      (w, id) => w.store.stepUnconfirmed(id, { step: "parent" }),
      (w, id) => w.store.stepRefused(id, { step: "parent" }),
    ];
    for (const outcome of outcomes) {
      const w = await world();
      const { id, hash } = await w.begun();
      await w.start(id, "parent");
      const { publishing } = await w.store.abandon(id, { by: OWNER });
      expect(publishing?.steps).toHaveLength(1);
      expect(await w.refusal(id, () => w.start(id, "parent"))).toContain("is abandoned");
      const after = await outcome(w, id);
      expect(after.state).toBe("abandoned");
      expect(after.publishing).not.toEqual(publishing);
      expect(await w.store.get(id)).toEqual(after);
      for (const work of [() => w.start(id, "parent"), () => w.start(id, "ticket a"), () => w.store.beginPublishing(id, { hash, target: TARGET }), () => w.store.publish(id)]) expect(await w.refusal(id, work)).toContain("is abandoned");
    }
  });

  it("works until register is done", async () => {
    const w = await world();
    for (const last of ["parent", "blocked b by a"]) {
      const { id } = await w.begun();
      await w.until(id, last);
      expect((await w.store.abandon(id, { by: OWNER })).publishing?.steps.at(-1)?.name).toBe(last);
    }
    const { id } = await w.begun();
    await w.until(id, "blocked b by a");
    await w.start(id, "register");
    expect((await w.store.abandon(id, { by: OWNER })).state).toBe("abandoned");
    expect((await w.finish(id, "register")).state).toBe("abandoned");

    const done = await w.begun();
    await w.until(done.id, "register");
    expect(await w.refusal(done.id, () => w.store.abandon(done.id, { by: OWNER }))).toContain("run publishing again");
    await w.start(done.id, "event");
    await w.refusal(done.id, () => w.store.abandon(done.id, { by: OWNER }));
    await w.finish(done.id, "event");
    expect((await w.store.publish(done.id)).state).toBe("published");
  });
});

describe("a refusal", () => {
  it("holds no text of the draft and nothing the caller gave", async () => {
    const w = await world();
    let count = 0;
    const said: string[] = [];
    const own = () => {
      said.push(`text-${(count += 1)}-of-the-draft`);
      return said.at(-1)!;
    };
    const [one, two, requirement] = [own(), own(), own()];
    const full = content({
      title: own(), objective: own(), background: own(), approach: own(),
      requirements: [{ id: requirement, text: own() }], nonGoals: [own()], assumptions: [own()],
      repositories: [`o/${own()}`], references: [`o/${own()}`],
      decisions: [{ decision: own(), reason: own(), alternatives: [{ option: own(), whyNot: own() }] }],
      risks: [{ risk: own(), mitigation: own() }], openQuestions: [{ question: own(), blocking: false }],
      evidence: [{ repository: `o/${own()}`, commit: "a".repeat(40), path: own(), note: own() }],
      tickets: [ticket(one, [two], { title: own(), problem: own(), outcome: own(), acceptance: [own()], outOfScope: [own()], covers: [requirement] }), ticket(two)],
    });
    const target = { ...TARGET, repository: full.repositories[0]! };
    const { id, hash } = await w.approved(full);
    const marker = "MARKER-5150";
    const messages: string[] = [];
    const refuse = async (...works: Array<() => Promise<unknown>>) => {
      for (const work of works) messages.push(await w.refusal(id, work));
    };
    const extra = (input: object) => ({ ...input, [marker]: 1 }) as never;
    await refuse(
      () => w.store.beginPublishing(id, { hash: marker, target }),
      () => w.store.beginPublishing(id, { hash, target: { ...target, repository: `o/${marker}` } }),
      () => w.store.beginPublishing(id, extra({ hash, target })),
      () => w.store.beginPublishing(id, { hash, target: { ...target, tracker: marker as never } }),
      () => w.start(id, "parent"),
      () => w.store.publish(id),
    );
    await w.store.beginPublishing(id, { hash, target });
    await refuse(() => w.start(id, `ticket ${one}`), () => w.start(id, marker), () => w.store.startStep(id, { step: "parent", bodyHash: marker }), () => w.store.startStep(id, { step: "parent" }), () => w.store.startStep(id, extra({ step: "parent" })));
    await w.start(id, "parent");
    await refuse(
      () => w.start(id, "parent", OTHER),
      () => w.finish(id, `ticket ${two}`),
      () => w.store.finishStep(id, { step: "parent" }),
      () => w.store.finishStep(id, { step: "parent", issue: { key: marker, url: marker } }),
      () => w.store.stepUnconfirmed(id, { step: marker }),
      () => w.store.stepRefused(id, { step: marker }),
      () => w.store.beginPublishing(id, { hash, target }),
      () => w.store.publish(id),
      () => w.revise(id),
    );
    await w.finish(id, "parent");
    await refuse(() => w.start(id, "parent"), () => w.start(id, `child ${two}`));
    for (const name of publishSteps(full).slice(1).map((step) => step.name)) {
      await w.start(id, name);
      await w.finish(id, name);
    }
    await refuse(() => w.start(id, "event"), () => w.store.abandon(id, { by: OWNER }));
    await w.edit(id, (d) => void d.publishing!.steps.splice(1, 1));
    await refuse(() => w.store.publish(id));
    expect(said).toHaveLength(27);
    for (const message of messages) for (const text of [...said, marker]) expect(message).not.toContain(text);
  });

  it("knows no draft by a wrong or an unknown id", async () => {
    const w = await world();
    const calls = (id: string) => [
      () => w.store.beginPublishing(id, { hash: BODY, target: TARGET }), () => w.start(id, "parent"), () => w.finish(id, "parent"),
      () => w.store.stepUnconfirmed(id, { step: "parent" }), () => w.store.stepRefused(id, { step: "parent" }), () => w.store.publish(id),
    ];
    for (const work of calls("../x")) await expect(work()).rejects.toThrow(DraftIdError);
    for (const work of calls("dr-00000000")) await expect(work()).rejects.toThrow(DraftNotFoundError);
  });
});

describe("the record on disk", () => {
  it("is refused as damaged with an unknown key, a wrong name of a step, or fields that do not fit it", async () => {
    const w = await world();
    const { id } = await w.begun();
    await w.until(id, "child a");
    await w.start(id, "ticket b");
    const good = await readFile(w.file(id), "utf8");
    type Loose = Record<string, any>;
    const edits: ReadonlyArray<(p: Loose, steps: Loose[]) => void> = [
      (p) => void (p.later = 1),
      (p) => void (p.target.later = 1),
      (p) => void (p.target.team = TEAM),
      (p) => void delete p.hash,
      (_p, s) => void (s[0]!.later = 1),
      (_p, s) => void (s[0]!.issue.later = 1),
      (_p, s) => void (s[0]!.name = "parents"),
      (_p, s) => void (s[1]!.name = "ticket A"),
      (_p, s) => void (s[2]!.name = "child"),
      (_p, s) => void (s[0]!.attempts = 0),
      (_p, s) => void delete s[0]!.bodyHash,
      (_p, s) => void delete s[0]!.issue,
      (_p, s) => void delete s[1]!.sectionHash,
      (_p, s) => void delete s[1]!.doneAt,
      (_p, s) => void (s[2]!.bodyHash = BODY),
      (_p, s) => void (s[2]!.unconfirmedAt = s[2]!.doneAt),
      (_p, s) => void (s[3]!.issue = issueOf(9)),
    ];
    for (const change of edits) {
      await writeFile(w.file(id), good);
      await w.edit(id, (d) => change(d.publishing as unknown as Loose, d.publishing!.steps as unknown as Loose[]));
      const bytes = await readFile(w.file(id));
      const error = await w.store.get(id).catch((reason: unknown) => reason);
      expect(error, change.toString()).toBeInstanceOf(DraftDamagedError);
      expect((error as Error).message).toContain("publishing");
      await expect(w.finish(id, "ticket b")).rejects.toThrow(DraftDamagedError);
      expect((await readFile(w.file(id))).equals(bytes)).toBe(true);
    }
  });

  it("is refused by every step when it skips one of the approved revision, or is for another revision", async () => {
    const w = await world();
    const { id } = await w.begun();
    await w.until(id, "event");
    const good = await readFile(w.file(id), "utf8");
    const works = [() => w.start(id, "event"), () => w.store.publish(id), () => w.finish(id, "event")];
    for (const at of [0, 3, 6]) {
      await writeFile(w.file(id), good);
      await w.edit(id, (d) => void d.publishing!.steps.splice(at, 1));
      for (const work of works) await expect(work()).rejects.toThrow(DraftDamagedError);
    }
    await writeFile(w.file(id), good);
    await w.edit(id, (d) => void (d.publishing!.hash = OTHER));
    for (const work of works) expect(await w.refusal(id, work)).toContain("is not the one whose publishing began");
  });

  it("changes nothing for a draft without it, and nothing in what the page is told", async () => {
    const w = await world();
    const { id } = await w.approved();
    expect(await w.store.get(id)).not.toHaveProperty("publishing");
    const service = new DraftsService({ stateDir: w.stateDir, store: w.store, passkeys: new PasskeyStore(join(w.stateDir, "passkey.json")), clock: w.clock, run: async () => ({ code: 127, stdout: "", stderr: "" }), providers: async () => ({}) as never, publishing: { trackers: () => Promise.reject(new Error("no tracker here")), events: () => { throw new Error("no events here"); } } });
    const before = await service.view(id);
    await w.store.beginPublishing(id, { hash: before.revision.hash, target: TARGET });
    await w.until(id, "ticket a");
    expect(await service.view(id)).toEqual(before);
  });

  it("counts every attempt of two processes at the same step", async () => {
    const w = await world();
    const { id } = await w.begun();
    const TURNS = 10;
    const script = `
      import { DraftStore } from ${JSON.stringify(join(ROOT, "src", "drafts", "store.ts"))};
      const clock = { now: () => Date.now(), sleep: () => new Promise((resolve) => setTimeout(resolve, 1)) };
      const store = new DraftStore({ stateDir: ${JSON.stringify(w.stateDir)}, clock });
      process.once("message", async () => {
        for (let i = 0; i < ${TURNS}; i += 1) await store.startStep(${JSON.stringify(id)}, { step: "parent", bodyHash: ${JSON.stringify(BODY)} });
        process.disconnect();
      });
      process.send("ready");
    `;
    const entry = join(w.stateDir, "child.ts");
    await writeFile(entry, script);
    // Bundled: Node alone cannot load all of what the store imports.
    await build({
      configFile: false, logLevel: "silent", publicDir: false, ssr: { noExternal: true },
      build: { ssr: true, outDir: join(w.stateDir, "dist"), minify: false, rolldownOptions: { input: { child: entry }, output: { entryFileNames: "[name].mjs" } } },
    });
    const children: ChildProcess[] = [0, 1].map(() => spawn(process.execPath, [join(w.stateDir, "dist", "child.mjs")], { stdio: ["ignore", "ignore", "inherit", "ipc"] }));
    const ends = children.map((child) => new Promise<number | null>((resolve) => child.once("close", resolve)));
    // Both have loaded before either starts, so their turns overlap.
    await Promise.all(children.map((child, i) => Promise.race([new Promise((resolve) => child.once("message", resolve)), ends[i]])));
    for (const child of children) if (child.connected) child.send("go");
    expect(await Promise.all(ends)).toEqual([0, 0]);
    expect(await w.steps(id)).toMatchObject([{ name: "parent", attempts: 2 * TURNS }]);
  });

  it("takes the last link of the largest draft in under a second", async () => {
    const w = await world();
    const all = Array.from({ length: 100 }, (_, i) => `t-${i}`);
    // As much text as the schema's 1 MiB leaves room for beside the links.
    const { id } = await w.begun(content({ tickets: all.map((name, i) => ticket(name, all.slice(0, i), { problem: "x".repeat(8_000) })) }));
    const steps = publishSteps((await w.store.revision(id)).content);
    const last = steps.findLastIndex((step) => step.kind === "blocked");
    expect(steps).toHaveLength(1 + 200 + 4_950 + 2);
    const at = w.now();
    await w.edit(id, (d) => {
      d.publishing!.steps = steps.slice(0, last).map(({ name, kind }, i) => ({
        name, startedAt: at, attemptedAt: at, attempts: 1, doneAt: at, ...(opensIssue(kind) ? { bodyHash: BODY, issue: issueOf(i + 1) } : {}), ...(kind === "ticket" ? { sectionHash: BODY } : {}),
      }));
    });
    // This thread's own CPU time, not the clock's: a busy machine makes the store wait, not work more.
    const from = process.threadCpuUsage();
    await w.start(id, steps[last]!.name);
    await w.finish(id, steps[last]!.name);
    const { user, system } = process.threadCpuUsage(from);
    expect((user + system) / 1_000).toBeLessThan(1_000);
    expect(await w.steps(id)).toHaveLength(last + 1);
  });
});
