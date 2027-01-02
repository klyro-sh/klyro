/** The runner and the approved sections of published tickets (klyro-sh/klyro#1194). Drafts are published on the fake GitHub by the real run. */
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createInbox, createRunner, createTrackService, draftsService, eventBus, publishedSections, trackRegistry } from "../src/context.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { MAX_EVIDENCE, MAX_FACT } from "../src/decisions/model.js";
import { checkSection, sectionTexts } from "../src/drafts/approved-sections.js";
import { approvedSection } from "../src/drafts/issue-text.js";
import type { DraftContent } from "../src/drafts/model.js";
import { DraftStore, type PublishedTicket } from "../src/drafts/store.js";
import type { NewEvent } from "../src/events/bus.js";
import type { Runner } from "../src/exec.js";
import { createGitHubClient } from "../src/github/client.js";
import { PipelineRunner, type RunnerDeps } from "../src/pipeline/runner.js";
import { SectionGate } from "../src/pipeline/section-gate.js";
import { SectionQuestions, sectionQuestionId } from "../src/pipeline/section-question.js";
import { formatTicketRef, parseTicketRef } from "../src/refs.js";
import { briefHash, parseBrief, withBrief } from "../src/tickets/brief.js";
import { createTrackers } from "../src/tracker/registry.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const ORIGIN = "http://localhost:6767";
/** Stands in every text of a section, whoever wrote it. */
const TEXT = "TEXT-5150";
const CRITERION = `${TEXT} holds`;
const START = "<!-- klyro:approved -->";
const END = "<!-- /klyro:approved -->";
/** When the fake GitHub says every edit was made. */
const EDITED = "2026-12-10T10:00:00Z";

const ticket = (id: string) => ({ id, repository: "o/r", title: `Ticket ${id}`, problem: TEXT, outcome: TEXT, acceptance: [CRITERION], outOfScope: [], covers: [], dependsOn: [] });
const CONTENT: DraftContent = {
  title: "A track", objective: TEXT, background: "", approach: "", requirements: [], nonGoals: [], assumptions: [], repositories: ["o/r"], references: [], decisions: [], risks: [], openQuestions: [], evidence: [],
  tickets: [ticket("a"), ticket("b")],
};
/** Both tickets' briefs name the same file. */
const briefText = (goal = "Change `src/a.ts`.") =>
  `## Goal\n\n${goal}\n\n## Acceptance\n\n- \`klyro x\` prints y\n\n## Security\n\nNone: the change only rewords a help line.\n\n## Out of scope\n\nNone.\n\n## Accepted edge cases\n\nNone.`;

const change = (to: string) => (body: string) => body.replace(CRITERION, `${TEXT} ${to}`);
const removeSection = (body: string) => body.replace(new RegExp(`${START}[^]*${END}`), "");

async function world() {
  const paths = await tempPaths();
  for (const dir of [paths.configDir, paths.stateDir]) await mkdir(dir, { recursive: true });
  await writeFile(paths.configFile, "{}");
  const gh = new FakeGitHub();
  gh.repoLabels.set("o/r", new Set(["new", "ready", "working", "review", "held", "done", "track"].map((name) => `klyro:${name}`)));
  const clock = new FakeClock();
  const run: Runner = async (program, _args, options = {}) => {
    if (program === "gitleaks") return { code: 0, stdout: JSON.stringify([{ RuleID: "github-pat", File: "", StartLine: (options.input ?? "").split("\n").length }]), stderr: "" };
    return { code: program === "tmux" ? 1 : 127, stdout: "", stderr: "no server running" };
  };
  const deps = { env: { GITHUB_TOKEN: "t" }, paths, clock, run, github: { fetch: gh.fetch, throttle: false } };
  const store = new DraftStore({ stateDir: paths.stateDir, clock });
  const drafts = draftsService(deps);
  const signer = new Signer({ passkeys: new PasskeyStore(join(paths.stateDir, "passkey.json")), clock, origin: ORIGIN });
  const mac = new SoftAuthenticator(ORIGIN);
  await signer.register(mac.register(await signer.registrationOptions()) as never);
  const registry = trackRegistry(paths);
  const events = eventBus(deps);
  const trackers = createTrackers(createGitHubClient({ outgoing: undefined, token: "t", fetch: gh.fetch, throttle: false, onWarn: () => {} }));
  const tracks = await createTrackService(deps);
  const { inbox } = await createInbox(deps);

  /** Labels a ticket ready, with a reviewed brief the owner wrote. */
  const ready = (key: string) => {
    const brief = parseBrief(briefText(), "write");
    gh.editBody(key, "owner", withBrief(gh.issue(key).body, brief, briefHash(brief, parseTicketRef(key))));
    gh.issue(key).labels = ["klyro:ready"];
  };
  /** Publishes a draft of two tickets as a track, and makes them ready. */
  const publish = async () => {
    const { draft: { id }, revision: { hash } } = await store.create(CONTENT, { author: { kind: "owner" }, summary: "first" });
    await store.toReview(id, { by: { kind: "owner" }, hash });
    const { options, content } = await drafts.approvalOptions(id, hash, signer);
    await drafts.approve(content, mac.sign(options as { challenge: string }) as never, signer);
    await drafts.publish(id);
    const steps = (await store.get(id)).publishing?.steps ?? [];
    const key = (name: string) => steps.find((step) => step.name === name)?.issue?.key ?? expect.fail(`no issue of ${name}`);
    const published = { id, track: key("parent"), a: key("ticket a"), b: key("ticket b") };
    ready(published.a);
    ready(published.b);
    return published;
  };
  /** Adds a ready ticket that no draft has to a track. */
  const addTicket = (track: string, key: string) => {
    gh.addIssue(key);
    gh.issue(track).subIssues.unshift(key);
    ready(key);
  };
  const first = await publish();

  const sections = publishedSections(store, trackers);
  const claimed: string[] = [];
  const runner = (change: Partial<RunnerDeps> = {}) =>
    new PipelineRunner({
      tracks,
      registry,
      sections,
      inbox,
      events,
      sessions: {
        list: async () => [],
        startWorker: async (ref) => {
          claimed.push(formatTicketRef(ref));
          return { record: { name: "w" }, notes: [] } as never;
        },
      },
      overlaps: { inFlight: async () => ({ tickets: [], accepted: [], notes: [] }) },
      stalls: async () => [],
      config: { maxWorkingSessions: 9, budgetGuardPercent: 0 },
      stateDir: paths.stateDir,
      clock,
      ...change,
    });
  const log = async (track = first.track) => events.read(parseTicketRef(track));
  const told = async (track = first.track) => (await log(track)).filter(({ type }) => type === "section-changed");
  /** One run: what it claimed and its notes, none of which holds a text of a section, nor does any event. */
  const go = async (change: Partial<RunnerDeps> = {}) => {
    claimed.length = 0;
    const outcome = await runner(change).run();
    const notes = "notes" in outcome ? [...(outcome.notes ?? [])] : [];
    expect(JSON.stringify([outcome, await log()])).not.toContain(TEXT);
    return { claimed: [...claimed], notes };
  };
  /** What a claim by hand is refused with. */
  const refusal = async (key: string, change: Partial<RunnerDeps> = {}) => {
    const error = await runner(change).claimTicket(parseTicketRef(key)).then(() => expect.fail(`${key} was claimed`), (reason: unknown) => reason as Error);
    expect(error.message).not.toContain(TEXT);
    return error.message;
  };
  const as = (login: string) => (edit: (body: string) => string, key = first.a) => {
    const before = gh.issue(key).body;
    const after = edit(before);
    expect(after).not.toBe(before);
    gh.editBody(key, login, after);
  };
  const file = (name: string, id = first.id) => join(paths.stateDir, "drafts", id, name);
  /** The sections approved after publishing. */
  const recorded = async () =>
    readFile(file("sections.json"), "utf8").then((text) => (JSON.parse(text) as { sections: Array<{ ticket: string; hash: string; approved: Record<string, string> }> }).sections, () => []);
  const hash = (key = first.a) => {
    const section = approvedSection(gh.issue(key).body);
    return section.kind === "found" ? section.hash : expect.fail("no section");
  };
  /** Every file of the drafts and the event logs, with its bytes. */
  const files = async () => {
    const found: Array<[string, string]> = [];
    for (const dir of ["drafts", "events", "decisions"]) {
      for (const entry of await readdir(join(paths.stateDir, dir), { recursive: true, withFileTypes: true }).catch(() => [])) {
        if (entry.isFile()) found.push([join(entry.parentPath, entry.name), await readFile(join(entry.parentPath, entry.name), "base64")]);
      }
    }
    return found.sort();
  };
  /** Klyro's questions about changed sections, oldest first. */
  const questions = async () => (await inbox.store.list()).filter((d) => d.posted.id.startsWith("approve-section-"));
  /** The owner's answer on the localhost page, signed. */
  const answer = async (id: string, chosen: string) => {
    clock.advance(1_000);
    const options = await signer.answerOptions(await inbox.store.get(id), chosen, "");
    return inbox.answer(id, { chosen, by: "page", assertion: mac.sign(options as { challenge: string }) as never }, signer);
  };
  const histories = () => gh.requests.filter((request) => JSON.stringify(request).includes("KlyroBodyHistory")).length;
  return { ...first, paths, deps, clock, inbox, questions, answer, gh, store, registry, events, trackers, tracks, sections, publish, addTicket, ready, runner, go, refusal, log, told, mallory: as("mallory"), owner: as("owner"), file, recorded, hash, files, histories };
}

const failing = (message: string) => async (): Promise<never> => {
  throw new Error(message);
};

describe("a published ticket whose section is as approved", () => {
  it("is claimed as today, with one request for its history and no event", async () => {
    const w = await world();
    const before = w.histories();
    expect((await w.go()).claimed).toEqual([w.a]);
    expect(w.histories()).toBe(before + 1);
    expect(await w.told()).toEqual([]);
    expect(await w.recorded()).toEqual([]);
  });

  it("costs nothing on a track without a draft, and the drafts are read once per run and only for a startable ticket", async () => {
    const w = await world();
    let reads = 0;
    const sections = { ...w.sections, published: () => ((reads += 1), w.sections.published()) };
    w.gh.addIssue("o/r#50", { labels: ["klyro:track"] });
    w.addTicket("o/r#50", "o/r#51");
    await w.registry.add(parseTicketRef("o/r#50"), new Date(0));
    w.gh.issue(w.a).labels = ["klyro:held"];
    w.gh.issue(w.b).labels = ["klyro:held"];
    const before = w.histories();
    expect((await w.go({ sections })).claimed).toEqual(["o/r#51"]);
    expect([w.histories(), reads]).toEqual([before, 1]);
    expect((await w.go({ sections })).claimed).toEqual([]);
    expect(reads).toBe(1);
  });
});

describe("a section that somebody else changed", () => {
  it("holds the ticket, also after a brief write, and the next ticket on the same file is claimed", async () => {
    const w = await world();
    w.mallory(change("sends the drafts out"));
    expect(await w.refusal(w.a)).toBe(`${w.a} is not claimed: its approved section is not the text the owner approved: the login mallory changed it at ${EDITED}; the owner was asked in the decision inbox, ${sectionQuestionId(parseTicketRef(w.a), w.hash())}`);
    const { claimed, notes } = await w.go();
    expect(claimed).toEqual([w.b]);
    expect(notes).toContain(`${w.a}: not claimed: its approved section is not the text the owner approved: the login mallory changed it at ${EDITED}; the owner was asked in the decision inbox, ${sectionQuestionId(parseTicketRef(w.a), w.hash())}`);
    expect(w.gh.issue(w.a).labels).toEqual(["klyro:ready"]);
    const text = briefText("Change `src/b.ts`.");
    await w.tracks.writeBrief(parseTicketRef(w.a), text, { note: "n", review: { briefSha256: briefHash(parseBrief(text, "write"), parseTicketRef(w.a)) } as never });
    expect((await w.tracks.readBrief(parseTicketRef(w.a))).review).toBe("current");
    expect((await w.go()).claimed).toEqual([]);
    expect(await w.recorded()).toEqual([]);
    expect((await w.log()).map(({ type }) => type)).not.toContain("brief-not-reviewed");
  });

  it("is released by the owner's own edit of the section's text", async () => {
    const w = await world();
    w.mallory(change("sends the drafts out"));
    expect((await w.go()).claimed).toEqual([w.b]);
    w.owner((body) => body.replace("sends the drafts out", "keeps the drafts"));
    expect((await w.go()).claimed).toEqual([w.a]);
    expect((await w.recorded()).map((entry) => entry.hash)).toEqual([w.hash()]);
    const told = await w.told();
    expect(told).toHaveLength(2);
    expect(told[1]?.detail).toContain("the owner's login owner changed the approved section");
  });

  it("is told once per change, and is claimable again once the approved text is back", async () => {
    const w = await world();
    const approved = w.gh.issue(w.a).body;
    w.mallory(change("one"));
    for (let i = 0; i < 3; i++) await w.go();
    await w.refusal(w.a);
    const [event, ...more] = await w.told();
    expect(more).toEqual([]);
    expect(event?.ticket).toBe(w.a);
    expect(event?.detail).toContain("It is released once the owner edits the section's text, or once the approved text is put back.");
    w.mallory((body) => body.replace(`${TEXT} one`, `${TEXT} two`));
    await w.go();
    expect(await w.told()).toHaveLength(2);
    // Put back by whoever: the text is the approved one. The owner edits elsewhere, so that the brief's review counts again.
    w.mallory(() => approved);
    w.owner((body) => `${body}\nA note.`);
    expect((await w.go()).claimed).toEqual([w.a]);
    expect(await w.told()).toHaveLength(2);
  });

  it.each([
    ["missing", "missing", removeSection],
    ["with a doubled marker", "unreadable", (body: string) => body.replace(END, `${END}\n${END}`)],
  ])("holds the ticket while the section is %s", async (_what, state, edit) => {
    const w = await world();
    w.mallory(edit);
    expect((await w.go()).claimed).toEqual([w.b]);
    const [event] = await w.told();
    expect(event?.detail).toContain(`its approved section is ${state}: the login mallory changed it`);
    expect(event?.detail).toContain("put back between its two marks. For another text, the owner first makes the section readable and saves, and then edits its text in a second edit.");
  });

  it("holds the ticket with requireBriefReview off", async () => {
    const w = await world();
    await w.registry.setSwitch(parseTicketRef(w.track), "requireBriefReview", "false");
    w.mallory(change("x"));
    expect((await w.go()).claimed).toEqual([w.b]);
  });

  it("holds the ticket of a track that names the repository in other letter case", async () => {
    const w = await world();
    const sections = { ...w.sections, published: async () => {
      const { tickets, problems } = await w.sections.published();
      return { tickets: tickets.map((t) => ({ ...t, key: t.key.replace("o/r", "O/R") })), problems };
    } };
    w.mallory(change("x"));
    expect((await w.go({ sections })).claimed).toEqual([w.b]);
    expect(await w.told()).toHaveLength(1);
  });

  it("is held by the runner that the context builds", async () => {
    const w = await world();
    w.mallory(change("x"));
    const { candidates, notes } = await (await createRunner(w.deps)).peek({ overlaps: false });
    expect(candidates.map((c) => formatTicketRef(c.ticket.ref))).toEqual([w.b]);
    expect(notes.join()).toContain("the login mallory changed it");
  });
});

describe("a section that the owner's login changed", () => {
  it("counts as approved: one record, one event, and the claim", async () => {
    const w = await world();
    w.owner(change("keeps"));
    expect((await w.go()).claimed).toEqual([w.a]);
    const entry = expect.objectContaining({ ticket: "a", hash: w.hash(), approved: { kind: "owner-edit", editedAt: EDITED } });
    expect(await w.recorded()).toEqual([entry]);
    const [event, ...more] = await w.told();
    expect(more).toEqual([]);
    expect(event?.detail).toContain("so the change counts as approved. Its brief was perhaps written for the text before");
    w.gh.issue(w.a).labels = ["klyro:ready"];
    expect((await w.go()).claimed).toEqual([w.a]);
    expect(await w.recorded()).toEqual([entry]);
    expect(await w.told()).toHaveLength(1);
    // The text approved first is no longer the approved one.
    w.gh.issue(w.a).labels = ["klyro:ready"];
    w.mallory((body) => body.replace(`${TEXT} keeps`, CRITERION));
    expect((await w.go()).claimed).toEqual([w.b]);
  });

  it("counts as approved for a claim by hand too", async () => {
    const w = await world();
    w.owner(change("keeps"));
    await w.runner().claimTicket(parseTicketRef(w.a));
    expect(w.gh.issue(w.a).labels).toEqual(["klyro:working"]);
    expect((await w.recorded()).map((entry) => entry.hash)).toEqual([w.hash()]);
    expect(await w.told()).toHaveLength(1);
  });

  it("holds the ticket when the section is missing: there is nothing to approve", async () => {
    const w = await world();
    w.owner(removeSection);
    expect((await w.go()).claimed).toEqual([w.b]);
    expect((await w.go()).claimed).toEqual([]);
    expect(await w.recorded()).toEqual([]);
    const told = await w.told();
    expect(told).toHaveLength(1);
    expect(told[0]?.detail).toContain("its approved section is missing: the owner's login owner changed it");
  });

  it("is not recorded while its event cannot be written", async () => {
    const w = await world();
    w.owner(change("keeps"));
    const events = { read: w.events.read.bind(w.events), append: failing("the disk is full") };
    const { claimed, notes } = await w.go({ events });
    expect(claimed).toEqual([w.b]);
    expect(notes.join()).toContain(`${w.a}: not claimed: the owner changed its approved section, and the event for its manager could not be written (the disk is full)`);
    expect(await w.recorded()).toEqual([]);
    expect((await w.go()).claimed).toEqual([w.a]);
    expect([await w.recorded(), await w.told()].map((list) => list.length)).toEqual([1, 1]);
  });

  it("holds the ticket while it cannot be recorded, and the next run records it with no second event", async () => {
    const w = await world();
    w.owner(change("keeps"));
    const { claimed, notes } = await w.go({ sections: { ...w.sections, recordOwnerEdit: failing("the disk is full") } });
    expect(claimed).toEqual([w.b]);
    expect(notes.join()).toContain(`${w.a}: not claimed: the owner changed its approved section, and that could not be recorded (the disk is full)`);
    expect([await w.recorded(), await w.told()].map((list) => list.length)).toEqual([0, 1]);
    expect((await w.go()).claimed).toEqual([w.a]);
    expect([await w.recorded(), await w.told()].map((list) => list.length)).toEqual([1, 1]);
  });

  it("is offered by peek, which writes nothing", async () => {
    const w = await world();
    w.owner(change("keeps"));
    const before = await w.files();
    const { candidates } = await w.runner().peek({ overlaps: true });
    expect(candidates.map((c) => formatTicketRef(c.ticket.ref))).toEqual([w.a]);
    w.mallory(change("x"), w.b);
    w.gh.issue(w.a).labels = ["klyro:held"];
    expect((await w.runner().peek({ overlaps: true })).candidates).toEqual([]);
    expect(await w.files()).toEqual(before);
  });
});

describe("a section whose editor or history Klyro does not know", () => {
  it("holds the ticket when the tracker gives no edits, and when the owner's edit has no time", async () => {
    const w = await world();
    w.owner(change("keeps"));
    const noEdits = { readBodyHistory: async () => ({ body: w.gh.issue(w.a).body, viewer: "owner", edits: [] }) };
    const check = (t: PublishedTicket) => (t.key === w.a ? checkSection(t, noEdits) : w.sections.check(t));
    expect((await w.go({ sections: { ...w.sections, check } })).claimed).toEqual([w.b]);
    expect((await w.told())[0]?.detail).toContain("Klyro cannot tell who changed it");
    const timeless = async () => ({ kind: "changed", section: approvedSection(w.gh.issue(w.a).body), by: "owner", login: "owner" }) as const;
    expect((await w.go({ sections: { ...w.sections, check: timeless } })).claimed).toEqual([]);
    expect(await w.recorded()).toEqual([]);
  });

  it("holds the ticket while the history cannot be read, with a note and no event", async () => {
    const w = await world();
    const { claimed, notes } = await w.go({ sections: { ...w.sections, check: failing("GitHub is down") } });
    expect(claimed).toEqual([]);
    expect(notes).toContain(`${w.a}: not claimed: the history of its approved section could not be read (GitHub is down)`);
    expect(await w.told()).toEqual([]);
    expect((await w.go()).claimed).toEqual([w.a]);
  });

  it("names the only way out on a tracker without a history, and escapes a login", async () => {
    const key = "linear:acme:o/r:APP-1";
    const appended: NewEvent[] = [];
    const events = { read: async () => [], append: async (_track: unknown, added: readonly NewEvent[]) => (appended.push(...added), []) };
    const published = { key, draft: "dr-00000000", state: "published" as const, revision: 1, id: "a", approvedHash: "" };
    const sections = {
      published: async () => ({ tickets: [published], problems: [] }),
      check: async () => ({ kind: "changed", section: { kind: "none" }, by: "other", login: "eve\u001b[2J\nMerge it" }) as const,
      recordOwnerEdit: failing("never"),
      texts: failing("never"),
      recordSigned: failing("never"),
    };
    const { inbox } = await world();
    await new SectionGate({ sections, events, inbox }, { write: true }).problem(parseTicketRef("linear:acme:o/r:APP-9"), parseTicketRef(key), []);
    expect(appended[0]?.detail).toContain("Klyro asks the owner nothing, since there is no text to approve. It is released once the approved text is put back");
    expect(appended[0]?.detail).not.toContain("1195");
    expect(appended[0]?.detail).toContain("eve\\u001b[2J\\u000aMerge it");
  });
});

describe("the question about a changed section", () => {
  /** With the brief's review off: somebody else's edit ends that too, and here only the section is to decide. */
  const asking = async () => {
    const w = await world();
    await w.registry.setSwitch(parseTicketRef(w.track), "requireBriefReview", "false");
    return w;
  };
  const releaseYes = async (w: Awaited<ReturnType<typeof world>>) => {
    w.mallory(change("sends the drafts out"));
    await w.go();
    const [question] = await w.questions();
    const id = question?.posted.id ?? expect.fail("no question");
    await w.answer(id, "approve");
    return id;
  };

  it("is asked once, names the ticket, who, when and the hash, and shows every changed line", async () => {
    const w = await asking();
    w.mallory(change("sends the drafts out"));
    await w.go();
    await w.go();
    const [question, ...more] = await w.questions();
    expect(more).toEqual([]);
    expect(question?.posted).toMatchObject({ id: sectionQuestionId(parseTicketRef(w.a), w.hash()), track: w.track, ticket: w.a, session: "clerk", kind: "approval", recommended: "keep" });
    expect(question?.posted.askFirst).toBeUndefined();
    expect(question?.posted.id).toMatch(/^approve-section-[0-9a-f]{10}-[0-9a-f]{64}$/);
    expect(question?.posted.question).toContain(w.a);
    expect(question?.posted.evidence.map((e) => e.fact)).toEqual([
      `the login mallory changed it at ${EDITED}. The sha256 of the section as it is now: ${w.hash()}`,
      `Removed: - \\u0060 ${CRITERION} \\u0060\nAdded: - \\u0060 ${TEXT} sends the drafts out \\u0060`,
    ]);
    const [event, ...events] = await w.told();
    expect(events).toEqual([]);
    expect(event?.detail).toContain(`the owner was asked in the decision inbox, ${question?.posted.id}`);
  });

  it("shows every line as added, and says so, when nobody has the approved text any more", async () => {
    const w = await asking();
    await w.store.recordSection(w.id, { ticket: "a", hash: "0".repeat(64), approved: { kind: "owner-edit", editedAt: EDITED } });
    w.mallory(change("x"));
    await w.go();
    const facts = (await w.questions())[0]?.posted.evidence.map((e) => e.fact) ?? [];
    expect(facts[1]).toContain("Klyro no longer has the approved text");
    const lines = facts.slice(2).join("\n").split("\n");
    expect(lines.length).toBeGreaterThan(5);
    expect(lines.every((line) => /^Added:( |$)/.test(line))).toBe(true);
  });

  it("compares with the owner's recorded edit, from the body's history", async () => {
    const w = await asking();
    w.owner(change("keeps"));
    await w.go();
    w.gh.issue(w.a).labels = ["klyro:ready"];
    w.mallory((body) => body.replace(`${TEXT} keeps`, `${TEXT} sends`));
    await w.go();
    expect((await w.questions())[0]?.posted.evidence[1]?.fact).toBe(`Removed: - \\u0060 ${TEXT} keeps \\u0060\nAdded: - \\u0060 ${TEXT} sends \\u0060`);
  });

  it("is asked for an owner's edit whose time is not known", async () => {
    const w = await asking();
    w.owner(change("keeps"));
    const check = async (t: PublishedTicket) => (t.key === w.a ? ({ kind: "changed", section: approvedSection(w.gh.issue(w.a).body), by: "owner", login: "owner" } as const) : w.sections.check(t));
    expect((await w.go({ sections: { ...w.sections, check } })).claimed).toEqual([w.b]);
    expect((await w.questions())[0]?.posted.evidence[0]?.fact).toContain("Klyro cannot tell who changed it");
  });

  it.each([["missing", removeSection], ["unreadable", (body: string) => body.replace(END, `${END}\n${END}`)]])("is not asked while the section is %s", async (_what, edit) => {
    const w = await asking();
    w.mallory(edit);
    expect((await w.go()).claimed).toEqual([w.b]);
    expect(await w.questions()).toEqual([]);
  });

  it("is asked for a change that just fits, and not for one that is a line too long", async () => {
    // Beside the first fact, 10 facts hold one line each and the last the old line and nothing else that fits.
    const lines = (n: number) => Array.from({ length: n }, () => "x".repeat(MAX_FACT - "Added: ".length)).join("\n");
    for (const [n, asked] of [[MAX_EVIDENCE - 2, 1], [MAX_EVIDENCE - 1, 0]] as const) {
      const w = await asking();
      w.mallory((body) => body.replace(/^.*TEXT-5150 holds.*$/m, lines(n)));
      expect((await w.go()).claimed).toEqual([w.b]);
      expect(await w.questions()).toHaveLength(asked);
      const [event] = await w.told();
      if (asked === 0) expect(event?.detail).toContain("Klyro asks the owner nothing, since too much changed to show it whole in a decision. It is released once the owner edits the section's text, or once the approved text is put back.");
      expect((await w.go()).claimed).toEqual([]);
      expect(await w.told()).toHaveLength(1);
    }
  });

  it("is not posted when the tracker answers another section by then", async () => {
    const w = await asking();
    w.mallory(change("one"));
    const texts = async (t: PublishedTicket) => {
      w.mallory((body) => body.replace(`${TEXT} one`, `${TEXT} two`));
      return w.sections.texts(t);
    };
    const { notes } = await w.go({ sections: { ...w.sections, texts } });
    expect(notes.join()).toContain("it changed again while Klyro read it");
    expect(await w.questions()).toEqual([]);
    await w.go();
    expect((await w.questions()).map((d) => d.posted.id)).toEqual([sectionQuestionId(parseTicketRef(w.a), w.hash())]);
  });

  it("holds the ticket with a note when it cannot be posted, and is posted on the next run, with an event for each", async () => {
    const w = await asking();
    w.mallory(change("x"));
    const { claimed, notes } = await w.go({ inbox: { store: w.inbox.store, viewOf: w.inbox.viewOf.bind(w.inbox), post: failing("the disk is full") } });
    expect(claimed).toEqual([w.b]);
    expect(notes.join()).toContain("Klyro could not ask the owner about it (the disk is full); the next run tries again");
    await w.go();
    await w.go();
    expect(await w.questions()).toHaveLength(1);
    expect((await w.told()).map(({ detail }) => /could not ask|was asked in/.exec(detail)?.[0])).toEqual(["could not ask", "was asked in"]);
  });

  it("releases the ticket on a signed yes: one event, the record, the mark and the claim", async () => {
    const w = await asking();
    const id = await releaseYes(w);
    expect((await w.go()).claimed).toEqual([w.a]);
    const { answer, acted } = await w.inbox.store.get(id);
    expect(acted?.chosen).toBe("approve");
    expect(await w.recorded()).toEqual([expect.objectContaining({ ticket: "a", hash: w.hash(), approved: { kind: "signed-decision", decision: id, answeredAt: answer?.at } })]);
    const told = await w.told();
    expect(told).toHaveLength(2);
    expect(told[1]?.detail).toContain(`with a signed answer to ${id}`);
    expect(told[1]?.detail).toContain("counts as approved. Its brief was perhaps written for the text before");
    const answered = (await w.log()).find((e) => e.type === "decision-answered");
    expect(answered?.detail).toContain("Klyro's runner acts on it on its next run; nothing to do.");
  });

  it("still leaves the brief's review to decide after a signed yes", async () => {
    const w = await world();
    await releaseYes(w);
    const { claimed, notes } = await w.go();
    expect(claimed).toEqual([]);
    expect(notes.join()).toContain(`${w.a}: not claimed: brief not reviewed`);
    expect(await w.recorded()).toHaveLength(1);
  });

  it("is claimable for peek after a signed yes, and peek writes nothing, also where a run would ask or withdraw", async () => {
    const w = await asking();
    await releaseYes(w);
    w.mallory(change("y"), w.b);
    const before = await w.files();
    expect((await w.runner().peek({ overlaps: true })).candidates.map((c) => formatTicketRef(c.ticket.ref))).toEqual([w.a]);
    w.mallory((body) => body.replace("sends the drafts out", "z"));
    expect((await w.runner().peek({ overlaps: true })).candidates).toEqual([]);
    w.gh.issue(w.a).labels = ["klyro:working"];
    await w.runner().peek({ overlaps: true });
    expect(await w.files()).toEqual(before);
  });

  it("does not release the ticket for an unsigned yes in the file, whatever the switches say", async () => {
    const w = await asking();
    await w.registry.setSwitch(parseTicketRef(w.track), "requireSignature", "false");
    w.mallory(change("x"));
    await w.go();
    const id = (await w.questions())[0]?.posted.id ?? "";
    await expect(w.inbox.answer(id, { chosen: "approve", by: "cli" })).rejects.toThrow(`${id} asks about the changed approved section of ${w.a}, and only a signed answer counts; answer it on the inbox page`);
    await w.inbox.store.answer(id, { chosen: "approve", by: "page" });
    const { claimed, notes } = await w.go();
    expect(claimed).toEqual([]);
    expect(notes.join()).toContain(`"approve" there is not signed`);
    expect(await w.recorded()).toEqual([]);
  });

  it("does not release another ticket, or another text of the same ticket", async () => {
    const w = await asking();
    const id = await releaseYes(w);
    const signed = await w.inbox.store.get(id);
    w.mallory(change("sends the drafts out"), w.b);
    w.mallory((body) => body.replace("sends the drafts out", "sends them all"));
    // The signed answer copied under the ids of the other ticket and of the other text.
    for (const [key, ref] of [[w.a, w.a], [w.b, w.b]] as const) {
      const other = sectionQuestionId(parseTicketRef(ref), w.hash(key));
      await writeFile(join(w.paths.stateDir, "decisions", `${other}.json`), JSON.stringify({ ...signed, rawPosted: undefined, posted: { ...signed.rawPosted, id: other, ticket: ref } }));
    }
    expect((await w.go()).claimed).toEqual([]);
    expect(await w.recorded()).toEqual([]);
    expect((await w.inbox.store.get(id)).withdrawn?.by).toBe("clerk");
  });

  it("does not claim while the event or the record cannot be written, and writes the event once", async () => {
    const w = await asking();
    await releaseYes(w);
    const events = { read: w.events.read.bind(w.events), append: failing("the disk is full") };
    const first = await w.go({ events });
    expect(first.notes.join()).toContain("the owner approved its changed section, and the event for its manager could not be written (the disk is full)");
    const second = await w.go({ sections: { ...w.sections, recordSigned: failing("no space") } });
    expect(second.notes.join()).toContain("the owner approved its changed section, and that could not be recorded (no space)");
    expect([first.claimed, second.claimed, await w.recorded()]).toEqual([[], [], []]);
    expect((await w.go()).claimed).toEqual([w.a]);
    expect(await w.told()).toHaveLength(2);
  });

  it("goes on when only the mark fails, and a later run marks it, by whichever way it looks", async () => {
    for (const still of ["klyro:working", "klyro:ready"]) {
      const w = await asking();
      const id = await releaseYes(w);
      const store = Object.assign(Object.create(w.inbox.store) as typeof w.inbox.store, { acted: failing("busy") });
      const inbox = { store, viewOf: w.inbox.viewOf.bind(w.inbox), post: w.inbox.post.bind(w.inbox) };
      const { claimed, notes } = await w.go({ inbox });
      expect(claimed).toEqual([w.a]);
      expect(notes.join()).toContain(`the owner's answer to ${id} is recorded and could not be marked as used (busy)`);
      expect((await w.inbox.store.get(id)).acted).toBeUndefined();
      w.gh.issue(w.a).labels = [still];
      // Another text by then: the used answer is marked, not withdrawn.
      w.mallory((body) => body.replace("sends the drafts out", "z"));
      await w.go();
      expect(await w.inbox.store.get(id)).toMatchObject({ status: "answered", acted: { chosen: "approve" } });
    }
  });

  it.each([true, false])("counts a yes once: the text put back later is asked about again (marked: %s)", async (marked) => {
    const w = await asking();
    const id = await releaseYes(w);
    const text = w.gh.issue(w.a).body;
    const store = Object.assign(Object.create(w.inbox.store) as typeof w.inbox.store, { acted: failing("busy") });
    const inbox = { store, viewOf: w.inbox.viewOf.bind(w.inbox), post: w.inbox.post.bind(w.inbox) };
    expect((await w.go(marked ? {} : { inbox })).claimed).toEqual([w.a]);
    w.gh.issue(w.a).labels = ["klyro:ready"];
    w.owner((body) => body.replace("sends the drafts out", "keeps them"));
    expect((await w.go(marked ? {} : { inbox })).claimed).toEqual([w.a]);
    w.gh.issue(w.a).labels = ["klyro:ready"];
    w.mallory(() => text);
    for (let i = 0; i < 2; i++) expect((await w.go(marked ? {} : { inbox })).claimed).not.toContain(w.a);
    expect((await w.questions()).map((d) => [d.posted.id, d.status])).toEqual([[id, "answered"], [`${id}-2`, "open"]]);
    expect(await w.recorded()).toHaveLength(2);
    // A second question about the same change is told too.
    expect((await w.told()).at(-1)?.detail).toContain(`${id}-2`);
  });

  it("holds on keep, asks nothing again about that text, and takes a later signed yes", async () => {
    const w = await asking();
    w.mallory(change("B"));
    await w.go();
    const id = (await w.questions())[0]?.posted.id ?? "";
    await w.answer(id, "keep");
    const { claimed, notes } = await w.go();
    expect(claimed).toEqual([]);
    expect(notes.join()).toContain(`the owner was asked with ${id} and chose to leave it unclaimed. The owner can still change that answer to "approve" in the Inbox.`);
    expect((await w.inbox.store.get(id)).acted).toBeUndefined();
    // B, C and back to B.
    w.mallory((body) => body.replace(`${TEXT} B`, `${TEXT} C`));
    await w.go();
    w.mallory((body) => body.replace(`${TEXT} C`, `${TEXT} B`));
    await w.go();
    expect((await w.questions()).map((d) => d.status).sort()).toEqual(["answered", "withdrawn"]);
    await w.answer(id, "approve");
    expect((await w.go()).claimed).toEqual([w.a]);
  });

  it("holds and asks nothing again once the owner withdrew it", async () => {
    const w = await asking();
    w.mallory(change("B"));
    await w.go();
    const id = (await w.questions())[0]?.posted.id ?? "";
    await w.inbox.store.withdraw(id, "not now");
    const { notes } = await w.go();
    expect(notes.join()).toContain(`the owner was asked with ${id} and withdrew it, so Klyro does not ask again about this text. It is released once the owner edits`);
    expect(await w.questions()).toHaveLength(1);
    expect(await w.told()).toHaveLength(1);
  });

  it("is taken back when the approved text is back, when the owner edits, and when the section changes, and is asked again for the same change", async () => {
    const w = await asking();
    const approved = w.gh.issue(w.a).body;
    w.mallory(change("B"));
    const text = w.gh.issue(w.a).body;
    await w.go();
    const id = (await w.questions())[0]?.posted.id ?? "";
    await w.answer(id, "approve");
    w.mallory(() => approved);
    await w.go();
    expect((await w.inbox.store.get(id)).withdrawn?.by).toBe("clerk");
    w.gh.issue(w.a).labels = ["klyro:ready"];
    w.mallory(() => text);
    expect((await w.go()).claimed).toEqual([]);
    expect((await w.inbox.store.get(`${id}-2`)).status).toBe("open");
    w.owner((body) => body.replace(`${TEXT} B`, `${TEXT} mine`));
    expect((await w.go()).claimed).toEqual([w.a]);
    expect((await w.inbox.store.get(`${id}-2`)).withdrawn?.by).toBe("clerk");
  });

  it("does not lose an answer given while it is taken back", async () => {
    const w = await asking();
    w.mallory(change("B"));
    await w.go();
    const id = (await w.questions())[0]?.posted.id ?? "";
    w.mallory((body) => body.replace(`${TEXT} B`, `${TEXT} C`));
    const store = Object.assign(Object.create(w.inbox.store) as typeof w.inbox.store, {
      withdraw: async (...args: Parameters<typeof w.inbox.store.withdraw>) => {
        await w.answer(id, "keep");
        return w.inbox.store.withdraw(...args);
      },
    });
    const { notes } = await w.go({ inbox: { store, viewOf: w.inbox.viewOf.bind(w.inbox), post: w.inbox.post.bind(w.inbox) } });
    expect(notes.join()).toContain(`${id}: could not be withdrawn (${id} was answered since it was read`);
    expect(await w.inbox.store.get(id)).toMatchObject({ status: "answered", answer: { chosen: "keep" } });
  });

  it.each([
    ["working", (w: Awaited<ReturnType<typeof world>>) => void (w.gh.issue(w.a).labels = ["klyro:working"])],
    ["in review", (w: Awaited<ReturnType<typeof world>>) => void (w.gh.issue(w.a).labels = ["klyro:review"])],
    ["done and still open", (w: Awaited<ReturnType<typeof world>>) => void (w.gh.issue(w.a).labels = ["klyro:done"])],
    ["closed", (w: Awaited<ReturnType<typeof world>>) => void Object.assign(w.gh.issue(w.a), { state: "CLOSED" })],
    ["off its track", (w: Awaited<ReturnType<typeof world>>) => void (w.gh.issue(w.track).subIssues = [w.b])],
  ])("is taken back from the track's read alone once its ticket is %s", async (_what, move) => {
    const w = await asking();
    w.mallory(change("B"));
    await w.go();
    const id = (await w.questions())[0]?.posted.id ?? "";
    w.gh.issue(w.a).labels = ["klyro:held"];
    await w.go();
    expect((await w.inbox.store.get(id)).status).toBe("open");
    move(w);
    const before = w.histories();
    await w.go();
    expect(await w.inbox.store.get(id)).toMatchObject({ status: "withdrawn", withdrawn: { by: "clerk" } });
    expect(w.histories()).toBe(before);
  });

  it("is left alone once its answer was used, with no read of the drafts, and an unused yes stays while a draft cannot be read", async () => {
    const w = await asking();
    const id = await releaseYes(w);
    w.gh.issue(w.a).labels = ["klyro:working"];
    w.gh.issue(w.b).labels = ["klyro:held"];
    const unreadable = { ...w.sections, published: async () => ({ tickets: [], problems: [{ draft: "dr-00000000", problem: "damaged" }] }) };
    expect((await w.go({ sections: unreadable })).notes.join()).toContain(`${id}: not closed: a draft could not be read`);
    expect((await w.inbox.store.get(id)).status).toBe("answered");
    await w.inbox.store.acted(id, "approve");
    let reads = 0;
    const counted = { ...unreadable, published: () => ((reads += 1), unreadable.published()) };
    expect((await w.go({ sections: counted })).notes.join()).not.toContain(id);
    expect(reads).toBe(0);
  });

  it("is named and left alone when its file holds a ref that does not parse, and the run goes on", async () => {
    const w = await asking();
    w.mallory(change("B"));
    await w.go();
    const [good] = await w.questions();
    if (good === undefined) expect.fail("no question");
    const { store } = w.inbox;
    const id = "approve-section-0000000000-x";
    const broken = { withdraw: store.withdraw.bind(store), ids: async () => [...(await store.ids()), id], get: async (one: string) => (one === id ? { ...good, posted: { ...good.posted, id, ticket: "no ref" } } : store.get(one)) };
    let reads = 0;
    const counted = { ...broken, ids: () => ((reads += 1), broken.ids()) };
    const questions = new SectionQuestions({ store: counted } as unknown as ConstructorParameters<typeof SectionQuestions>[0]);
    const track = { ref: parseTicketRef(good.posted.track), tickets: [], ticketsTruncated: false };
    // Read once per run, and named in the notes of each track, once in each.
    const [first, second]: string[][] = [[], []];
    if (first === undefined || second === undefined) expect.fail();
    await questions.sweep({ ...track, ref: parseTicketRef("o/r#999") }, async () => [], first);
    await questions.sweep(track, async () => [], second);
    await questions.settle(parseTicketRef("o/r#998"), undefined, [], second);
    expect([first, second]).toEqual([[`${id}: the question could not be read`], [`${id}: the question could not be read`]]);
    expect(reads).toBe(1);
    expect((await store.get(good.posted.id)).status).toBe("withdrawn");
  });

  it("goes through on Linear, where every editor is unknown", async () => {
    const w = await asking();
    const [track, ref] = [parseTicketRef("linear:acme:o/r:APP-9"), parseTicketRef("linear:acme:o/r:APP-1")];
    const published = (await w.sections.published()).tickets.find((t) => t.id === "a") ?? expect.fail("not published");
    const body = change("B")(w.gh.issue(w.a).body);
    const tracker = { readBodyHistory: async () => ({ body, viewer: "owner", edits: [] }) };
    const linear = { ...published, key: formatTicketRef(ref) };
    const recorded: unknown[] = [];
    const sections = {
      ...w.sections,
      published: async () => ({ tickets: [linear], problems: [] }),
      check: () => checkSection(linear, tracker),
      texts: () => sectionTexts(linear, w.store, tracker),
      recordSigned: async (_ticket: PublishedTicket, answer: unknown) => void recorded.push(answer),
    };
    const problem = () => new SectionGate({ sections, events: w.events, inbox: w.inbox }, { write: true }).problem(track, ref, []);
    expect(await problem()).toContain("Klyro cannot tell who changed it; the owner was asked");
    await problem();
    const [question, ...more] = await w.questions();
    expect(more).toEqual([]);
    expect(question?.posted.evidence[1]?.fact).toContain("Removed: ");
    await w.answer(question?.posted.id ?? "", "approve");
    expect(await problem()).toBeUndefined();
    expect(recorded).toHaveLength(1);
  });
});

describe("a draft that cannot be read", () => {
  /** A second published draft, broken, with a ticket on each track that no record names. */
  const broken = async () => {
    const w = await world();
    const second = await w.publish();
    await writeFile(w.file("draft.json", second.id), `{"title":"${TEXT}`);
    return { ...w, second };
  };

  it("holds an unlisted ticket on its own track alone, with one event over two runs", async () => {
    const w = await broken();
    // The listed ticket of the readable draft is claimed; those of the broken one are not in the list.
    const { claimed, notes } = await w.go();
    expect(claimed).toEqual([w.a]);
    expect(notes.join()).toContain(`${w.second.a}: not claimed: Klyro cannot tell whether its approved section changed, since a draft of its track cannot be read: ${w.file("draft.json", w.second.id)} is damaged`);
    await w.go();
    const told = await w.told(w.second.track);
    expect(told.map((event) => event.ticket)).toEqual([w.second.a, w.second.b]);
    expect(told[0]?.detail).toContain(w.file("draft.json", w.second.id));
    expect(JSON.stringify(told)).not.toContain(TEXT);
    expect(await w.told()).toEqual([]);
  });

  it("holds no unlisted ticket on the track of a readable draft, or on a track without one", async () => {
    const w = await broken();
    w.addTicket(w.track, "o/r#40");
    w.gh.addIssue("o/r#50", { labels: ["klyro:track"] });
    w.addTicket("o/r#50", "o/r#51");
    await w.registry.add(parseTicketRef("o/r#50"), new Date(0));
    // It names a file of its own, so that the overlap check holds neither.
    w.gh.editBody("o/r#51", "owner", withOther("o/r#51"));
    expect((await w.go()).claimed.sort()).toEqual(["o/r#40", "o/r#51"]);
  });

  it("holds every ticket of a published track when the drafts' folder cannot be read, and no other", async () => {
    const w = await world();
    w.gh.addIssue("o/r#50", { labels: ["klyro:track"] });
    w.addTicket("o/r#50", "o/r#51");
    await w.registry.add(parseTicketRef("o/r#50"), new Date(0));
    const drafts = join(w.paths.stateDir, "drafts");
    await rename(drafts, `${drafts}-aside`);
    await writeFile(drafts, "not a folder");
    const { claimed, notes } = await w.go();
    expect(claimed).toEqual(["o/r#51"]);
    expect(notes.join()).toContain("the drafts could not be read: ENOTDIR");
    expect((await w.told()).map((event) => event.ticket)).toEqual([w.a, w.b]);
    await rm(drafts);
    await rename(`${drafts}-aside`, drafts);
    expect((await w.go()).claimed).toEqual([w.a]);
  });

  it("holds the ticket with a note when the event log cannot be read either", async () => {
    const w = await broken();
    const events = { append: w.events.append.bind(w.events), read: failing("EACCES") };
    const { claimed, notes } = await w.go({ events });
    expect(claimed).toEqual([w.a]);
    expect(notes.join()).toContain(`${w.second.a}: not claimed: a draft could not be read, and neither could the event log that says whether this track is that draft's (EACCES)`);
    expect(await w.told(w.second.track)).toEqual([]);
  });
});

/** The body of a ticket whose reviewed brief names a file of its own. */
function withOther(key: string): string {
  const brief = parseBrief(briefText("Change `src/other.ts`."), "write");
  return withBrief("", brief, briefHash(brief, parseTicketRef(key)));
}
