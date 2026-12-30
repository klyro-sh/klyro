/** The tickets Klyro published, and the sections approved after publishing (klyro-sh/klyro#1193). */
import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { issueMarker } from "../src/drafts/issue-text.js";
import { type Draft, type DraftAuthor, type DraftContent, opensIssue, stepKind } from "../src/drafts/model.js";
import { DraftDamagedError, DraftError, DraftIdError, DraftNotFoundError, DraftStore, DraftVersionError } from "../src/drafts/store.js";
import { publishSteps } from "../src/drafts/publish-steps.js";
import { FakeTracker } from "./fake-tracker.js";
import { FakeClock, tempDir } from "./helpers.js";

const OWNER: DraftAuthor = { kind: "owner" };
const EDITED = "2026-12-30T02:00:00Z";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const [NEW, NEWER] = [sha("new"), sha("newer")];
const TITLE = "A text of the draft";

const ticket = (id: string, dependsOn: string[] = []) => ({ id, repository: "o/r", title: TITLE, problem: id, outcome: "", acceptance: [], outOfScope: [], covers: [], dependsOn });
const CONTENT: DraftContent = {
  title: TITLE, objective: "", background: "", approach: "", requirements: [], nonGoals: [], assumptions: [], repositories: ["o/r"], references: [], decisions: [], risks: [], openQuestions: [], evidence: [],
  tickets: [ticket("a"), ticket("b", ["a"])],
};
const NAMES = publishSteps(CONTENT).map(({ name }) => name);

async function world() {
  const stateDir = await tempDir();
  const clock = new FakeClock();
  const store = new DraftStore({ stateDir, clock });
  const file = (id: string, name = "sections.json") => join(stateDir, "drafts", id, name);
  let issue = 0;
  /** A draft whose publishing took every step up to `last`; the step after it is begun only. */
  const publishedUntil = async (last: string) => {
    const { draft: { id }, revision: { hash } } = await store.create(CONTENT, { author: OWNER, summary: "first" });
    await store.toReview(id, { by: OWNER, hash });
    const approval = { revision: 1, hash, at: new Date(clock.now()).toISOString(), signature: { credentialId: "c", nonce: "n", assertion: {} } };
    await store.approve(id, { approval, seen: { state: "in-review", approvals: 0, returns: 0 } });
    await store.beginPublishing(id, { hash, target: { tracker: "github", owner: "olive", repository: "o/r" } });
    for (const step of NAMES) {
      const opens = opensIssue(stepKind(step));
      await store.startStep(id, { step, ...(opens ? { bodyHash: sha("body") } : {}) });
      if (NAMES.indexOf(step) > NAMES.indexOf(last)) break;
      issue += opens ? 1 : 0;
      await store.finishStep(id, { step, ...(opens ? { issue: { key: `o/r#${issue}`, url: `https://github.com/o/r/issues/${issue}` } } : {}) });
    }
    return id;
  };
  const published = async () => {
    const id = await publishedUntil("event");
    await store.publish(id);
    return id;
  };
  const first = async (id: string, name: string) => (await store.get(id)).publishing?.steps.find((s) => s.name === `ticket ${name}`)?.sectionHash;
  const record = (id: string, hash = NEW, name = "a") => store.recordSection(id, { ticket: name, hash, approved: { kind: "owner-edit", editedAt: EDITED } });
  const approvedHash = async (id: string, name = "a", from = store) => (await from.publishedTickets()).tickets.find((t) => t.draft === id && t.id === name)?.approvedHash;
  return { stateDir, clock, store, file, publishedUntil, published, first, record, approvedHash };
}

describe("a section approved with a signed answer", () => {
  it("is recorded beside an owner's edit, and its decision counts once in the draft", async () => {
    const w = await world();
    const id = await w.published();
    await w.record(id);
    const approved = { kind: "signed-decision", decision: "approve-section-x", answeredAt: EDITED } as const;
    expect(await w.store.recordSection(id, { ticket: "a", hash: NEWER, approved })).toBe(true);
    const [a, b] = await w.store.publishedTicketsOf(id);
    expect(a).toMatchObject({ approvedHash: NEWER, approved, usedDecisions: ["approve-section-x"] });
    expect(b?.usedDecisions).toEqual(["approve-section-x"]);
    for (const hash of [NEW, NEWER]) await expect(w.store.recordSection(id, { ticket: "a", hash, approved })).rejects.toThrow("it counts once");
    expect(await w.approvedHash(id)).toBe(NEWER);
  });
});

describe("publishedTickets", () => {
  it("gives the tickets of a published draft and of one that stopped, and none of a draft never published", async () => {
    const w = await world();
    expect(await w.store.publishedTickets()).toEqual({ tickets: [], problems: [] });
    const done = await w.published();
    w.clock.advance(1_000);
    const stopped = await w.publishedUntil("child a");
    w.clock.advance(1_000);
    await w.store.create(CONTENT, { author: OWNER, summary: "never published" });
    const hashes = { a: await w.first(done, "a"), b: await w.first(done, "b") };
    expect(hashes.a).toMatch(/^[0-9a-f]{64}$/);
    expect(hashes.a).not.toBe(hashes.b);
    const expected = [
      { key: "o/r#2", draft: done, state: "published", revision: 1, id: "a", approvedHash: hashes.a },
      { key: "o/r#3", draft: done, state: "published", revision: 1, id: "b", approvedHash: hashes.b },
      // Its ticket b is begun and not done.
      { key: "o/r#5", draft: stopped, state: "approved", revision: 1, id: "a", approvedHash: hashes.a },
    ];
    expect(await w.store.publishedTickets()).toEqual({ tickets: expected, problems: [] });
    await w.store.abandon(stopped, { by: OWNER });
    expect(await w.store.publishedTickets()).toEqual({ tickets: [...expected.slice(0, 2), { ...expected[2], state: "abandoned" }], problems: [] });
  });

  it("gives the parent issue of each draft that opened one, with the draft's state", async () => {
    const w = await world();
    expect(await w.store.publishedTracks()).toEqual({ tracks: [], problems: [] });
    const done = await w.published();
    w.clock.advance(1_000);
    const stopped = await w.publishedUntil("parent");
    w.clock.advance(1_000);
    await w.store.create(CONTENT, { author: OWNER, summary: "never published" });
    expect(await w.store.publishedTracks()).toEqual({ problems: [], tracks: [
      { draft: done, state: "published", revision: 1, parent: { key: "o/r#1", url: "https://github.com/o/r/issues/1" } },
      { draft: stopped, state: "approved", revision: 1, parent: { key: "o/r#4", url: "https://github.com/o/r/issues/4" } },
    ] });
  });

  it("takes no issue for published because of its marker", async () => {
    const w = await world();
    const id = await w.publishedUntil("child a");
    const tracker = new FakeTracker();
    // Its step is begun, so an issue of it may be open; anybody can write the marker too.
    tracker.seed("o/r#9", { body: `${issueMarker(id, "b")}\n` });
    expect((await w.store.publishedTickets()).tickets.map((t) => t.key)).toEqual(["o/r#2"]);
  });

  it("names each draft it cannot read, and still gives the others' tickets", async () => {
    const w = await world();
    const [good, badDraft, badSections] = [await w.published(), await w.published(), await w.published()];
    await writeFile(w.file(badDraft, "draft.json"), `{"title":"${TITLE}"`);
    await writeFile(w.file(badSections), `{"title":"${TITLE}"`);
    const { tickets, problems } = await w.store.publishedTickets();
    expect(tickets.map((t) => [t.draft, t.id])).toEqual([[good, "a"], [good, "b"]]);
    expect(problems).toHaveLength(2);
    expect(problems).toEqual(expect.arrayContaining([{ draft: badDraft, problem: expect.stringContaining(w.file(badDraft, "draft.json")) }, { draft: badSections, problem: expect.stringContaining(w.file(badSections)) }]));
    expect(JSON.stringify(problems)).not.toContain(TITLE);
  });
});

describe("recordSection", () => {
  it("makes a hash the one approved last, for that ticket alone, also for a new store", async () => {
    const w = await world();
    const id = await w.published();
    const other = await w.first(id, "b");
    expect(await w.record(id)).toBe(true);
    expect(await w.approvedHash(id)).toBe(NEW);
    expect((await w.store.publishedTicketsOf(id)).map((t) => [t.id, t.approved])).toEqual([["a", { kind: "owner-edit", editedAt: EDITED }], ["b", undefined]]);
    w.clock.advance(1_000);
    expect(await w.record(id, NEWER)).toBe(true);
    const fresh = new DraftStore({ stateDir: w.stateDir, clock: w.clock });
    expect(await w.approvedHash(id, "a", fresh)).toBe(NEWER);
    expect(await w.approvedHash(id, "b", fresh)).toBe(other);
    const at = (ms: number) => new Date(w.clock.now() + ms).toISOString();
    const approved = { kind: "owner-edit", editedAt: EDITED };
    expect(JSON.parse(await readFile(w.file(id), "utf8"))).toEqual({
      version: 1,
      draft: id,
      sections: [{ ticket: "a", hash: NEW, approved, at: at(-1_000) }, { ticket: "a", hash: NEWER, approved, at: at(0) }],
    });
    expect((await stat(w.file(id))).mode & 0o777).toBe(0o600);
  });

  it("writes nothing for the hash approved last, and takes an earlier one again", async () => {
    const w = await world();
    const id = await w.published();
    const first = (await w.first(id, "a")) ?? "";
    expect(await w.record(id, first)).toBe(false);
    await expect(readFile(w.file(id))).rejects.toThrow("ENOENT");
    await w.record(id);
    const before = await stat(w.file(id));
    expect(await w.record(id)).toBe(false);
    expect((await stat(w.file(id))).ino).toBe(before.ino);
    expect(await w.record(id, first)).toBe(true);
    expect(await w.approvedHash(id)).toBe(first);
  });

  it("refuses a ticket whose step is not done, an unknown one and a text that is no sha256", async () => {
    const w = await world();
    const id = await w.publishedUntil("child a");
    await w.record(id);
    const before = await readFile(w.file(id));
    for (const [hash, name] of [[NEWER, "b"], [NEWER, "gone"], [TITLE, "a"], [NEWER.toUpperCase(), "a"], [NEWER, TITLE]] as const) {
      const error = await w.record(id, hash, name).then(() => undefined, (e: unknown) => e as Error);
      expect(error).toBeInstanceOf(DraftError);
      expect(error?.message).toContain(id);
      expect(error?.message).not.toContain(TITLE);
    }
    expect((await readFile(w.file(id))).equals(before)).toBe(true);
    const { draft } = await w.store.create(CONTENT, { author: OWNER, summary: "never published" });
    await expect(w.record(draft.id)).rejects.toThrow(DraftError);
    await expect(readFile(w.file(draft.id))).rejects.toThrow("ENOENT");
    await expect(w.record("dr-00000000")).rejects.toThrow(DraftNotFoundError);
    await expect(w.record("../x")).rejects.toThrow(DraftIdError);
  });

  it.each<[string, (id: string) => string, typeof DraftDamagedError | typeof DraftVersionError]>([
    ["is damaged", () => `{"${TITLE}`, DraftDamagedError],
    ["has an unknown way of approval", (id) => JSON.stringify({ version: 1, draft: id, sections: [{ ticket: "a", hash: NEW, at: EDITED, approved: { kind: TITLE } }] }), DraftDamagedError],
    ["names no decision for a signed one", (id) => JSON.stringify({ version: 1, draft: id, sections: [{ ticket: "a", hash: NEW, at: EDITED, approved: { kind: "signed-decision", decision: "No Id", answeredAt: EDITED } }] }), DraftDamagedError],
    ["has version 2", (id) => JSON.stringify({ version: 2, draft: id, sections: [] }), DraftVersionError],
    ["is another draft's", () => JSON.stringify({ version: 1, draft: "dr-00000000", sections: [] }), DraftDamagedError],
  ])("refuses a file that %s, in the read and the write, and leaves it as it is", async (_name, text, kind) => {
    const w = await world();
    const id = await w.published();
    await writeFile(w.file(id), text(id));
    const { tickets, problems } = await w.store.publishedTickets();
    expect(tickets).toEqual([]);
    expect(problems).toEqual([{ draft: id, problem: expect.stringContaining(w.file(id)) }]);
    const error = await w.record(id).then(() => undefined, (e: unknown) => e as Error);
    expect(error).toBeInstanceOf(kind);
    expect(`${error?.message}${JSON.stringify(problems)}`).not.toContain(TITLE);
    expect(await readFile(w.file(id), "utf8")).toBe(text(id));
  });

  it("changes nothing in draft.json", async () => {
    const w = await world();
    const id = await w.published();
    const before = JSON.parse(await readFile(w.file(id, "draft.json"), "utf8")) as Draft;
    await w.record(id);
    expect(JSON.parse(await readFile(w.file(id, "draft.json"), "utf8"))).toEqual(before);
  });
});
