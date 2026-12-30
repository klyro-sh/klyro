import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock } from "../src/clock.js";
import { canonicalJson } from "../src/decisions/model.js";
import {
  canMove,
  contentSchema,
  type Draft,
  DRAFT_MOVES,
  DRAFT_STATES,
  type DraftAuthor,
  type DraftContent,
  type DraftRevision,
  draftSchema,
  type DraftState,
  type DraftTicket,
  revisionHash,
  revisionSchema,
} from "../src/drafts/model.js";
import { DraftError, DraftNotFoundError, DraftStore, DraftVersionError } from "../src/drafts/store.js";
import { draftDiff, draftMarkdown } from "../src/drafts/text.js";
import { unwrap } from "../src/markdown-lines.js";
import { FakeClock, tempDir } from "./helpers.js";

/** When set, the write of a file whose path ends with it fails. */
const disk = vi.hoisted(() => ({ failOn: undefined as string | undefined }));
vi.mock("../src/fsutil.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/fsutil.js")>();
  return {
    ...real,
    writeFileAtomic: async (...args: Parameters<typeof real.writeFileAtomic>) => {
      if (disk.failOn !== undefined && args[0].endsWith(disk.failOn)) throw new Error("disk full");
      return real.writeFileAtomic(...args);
    },
  };
});
beforeEach(() => {
  disk.failOn = undefined;
});

const OWNER: DraftAuthor = { kind: "owner" };
const SESSION: DraftAuthor = { kind: "session", session: "klyro-author-1" };
const MARKER = "MARKER-5150";
const RLO = "\u202e";
const x = (length: number) => "x".repeat(length);
const times = <T>(count: number, make: (i: number) => T): T[] => Array.from({ length: count }, (_, i) => make(i));

const EMPTY: DraftContent = {
  title: "A track",
  objective: "",
  background: "",
  approach: "",
  requirements: [],
  nonGoals: [],
  assumptions: [],
  repositories: [],
  references: [],
  decisions: [],
  risks: [],
  openQuestions: [],
  evidence: [],
  tickets: [],
};
const TICKET: DraftTicket = { id: "store", repository: "o/r", title: "T", problem: "", outcome: "", acceptance: [], outOfScope: [], covers: [], dependsOn: [] };
const EVIDENCE = { repository: "o/r", commit: "a".repeat(40), path: "src/a.ts", note: "" };
const content = (change: Partial<DraftContent> = {}): DraftContent => ({ ...EMPTY, ...change });
const ticket = (change: Partial<DraftTicket> = {}): DraftTicket => ({ ...TICKET, ...change });

/** A draft in which every field is filled, each text its own. */
const FULL: DraftContent = {
  title: "full-title",
  objective: "full-objective",
  background: "full-background",
  approach: "full-approach\nfull-approach-2",
  requirements: [{ id: "req-one", text: "full-requirement" }, { id: "req-two", text: "full-requirement-2" }],
  nonGoals: ["full-non-goal", "full-non-goal-2"],
  assumptions: ["full-assumption", "full-assumption-2"],
  repositories: ["full-owner/full-repo", "full-owner/full-repo-2"],
  references: ["full-owner/full-reference", "full-owner/full-reference-2"],
  decisions: [{ decision: "full-decision", reason: "full-reason", alternatives: [{ option: "full-option", whyNot: "full-why-not" }] }],
  risks: [{ risk: "full-risk", mitigation: "full-mitigation" }],
  openQuestions: [{ question: "full-question", blocking: true }],
  evidence: [{ repository: "full-owner/evidence-repo", commit: "c".repeat(40), path: "full/path.ts", line: 4711, note: "full-note" }],
  tickets: [
    {
      id: "ticket-one",
      repository: "full-owner/ticket-repo",
      title: "full-ticket-title",
      problem: "full-problem",
      outcome: "full-outcome",
      acceptance: ["full-acceptance"],
      outOfScope: ["full-out-of-scope"],
      covers: ["req-one"],
      dependsOn: ["ticket-two"],
    },
    ticket({ id: "ticket-two" }),
  ],
};

async function world(newId?: () => string) {
  const stateDir = await tempDir();
  const clock = new FakeClock();
  const store = new DraftStore({ stateDir, clock, ...(newId === undefined ? {} : { newId }) });
  const dir = join(stateDir, "drafts");
  const draftFile = (id: string) => join(dir, id, "draft.json");
  const revisionFile = (id: string, number: number) => join(dir, id, "revisions", `${number}.json`);
  return { stateDir, clock, store, dir, draftFile, revisionFile };
}
type World = Awaited<ReturnType<typeof world>>;

/** A draft with `count` revisions, titled `title 1` and on. */
async function made(w: World, count = 1): Promise<string> {
  const { draft } = await w.store.create(content({ title: "title 1" }), { author: SESSION, summary: "change 1" });
  for (let n = 2; n <= count; n += 1) {
    w.clock.advance(1_000);
    await w.store.revise(draft.id, { base: n - 1, content: content({ title: `title ${n}` }), author: SESSION, summary: `change ${n}` });
  }
  return draft.id;
}

async function editJson(file: string, change: (value: Record<string, unknown>) => void): Promise<void> {
  const value = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  change(value);
  await writeFile(file, JSON.stringify(value));
}

const plantState = (w: World, id: string, state: DraftState) => editJson(w.draftFile(id), (d) => void (d.state = state));

/** Every file and folder under `dir`, files with their content. */
async function tree(dir: string): Promise<Record<string, string>> {
  const all: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    all[path] = entry.isFile() ? await readFile(path, "utf8") : "folder";
  }
  return all;
}

const messageOf = async (work: Promise<unknown>): Promise<string> => work.then(() => "resolved", (error: Error) => error.message);
const revise = (w: World, id: string, base: number, title = "another title") => w.store.revise(id, { base, content: content({ title }), author: SESSION, summary: "a change" });

/** What the schema says of a content, one `path: message` per issue. */
const problems = (value: unknown): string[] => contentSchema.safeParse(value).error?.issues.map((i) => `${i.path.join(".")}: ${i.message}`) ?? [];

describe("DraftStore", () => {
  it("gives the same content and hash for each revision after a restart", async () => {
    const w = await world();
    const first = await w.store.create(FULL, { author: OWNER, summary: "first" });
    const id = first.draft.id;
    const second = await w.store.revise(id, { base: 1, content: { ...FULL, title: "second" }, author: SESSION, summary: "second" });
    const third = await w.store.revise(id, { base: 2, content: { ...FULL, title: "third" }, author: OWNER, summary: "third" });
    expect(first.draft).toMatchObject({ state: "draft", stateAt: first.revision.at, createdAt: first.revision.at, stateBy: OWNER });

    const again = new DraftStore({ stateDir: w.stateDir, clock: new FakeClock() });
    for (const [i, write] of [first, second, third].entries()) {
      expect(write.created).toBe(true);
      expect(write.revision).toMatchObject({ number: i + 1, base: i === 0 ? null : i, draft: id });
      expect(await again.revision(id, i + 1)).toEqual(write.revision);
    }
    expect((await again.revision(id, 1)).content).toEqual(FULL);
    expect(await again.revision(id)).toEqual(third.revision);
    expect(await again.get(id)).toEqual(third.draft);
    expect(new Set([first, second, third].map((write) => write.revision.hash)).size).toBe(3);
    await expect(again.revision(id, 4)).rejects.toThrow(/no such revision; its newest is 3/);
  });

  it("lets one of two writers on the same base win, and tells the other to read again", async () => {
    const w = await world();
    const id = await made(w);
    // Waiting for the lock lets the other writer go on, and never runs out of time.
    const clock: Clock = { now: () => w.clock.now(), sleep: () => new Promise((resolve) => setImmediate(resolve)) };
    const results = await Promise.allSettled(
      ["left", "right"].map((title) => new DraftStore({ stateDir: w.stateDir, clock }).revise(id, { base: 1, content: content({ title }), author: SESSION, summary: title })),
    );
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((lost.reason as Error).message).toMatch(/the newest revision of draft dr-[0-9a-f]{8} is 2,.*read it again/);
    expect((await w.store.get(id)).revisions).toHaveLength(2);
    expect(await readdir(join(w.dir, id, "revisions"))).toHaveLength(2);
  });

  it("never changes a revision's file, after later revisions and after abandon", async () => {
    const w = await world();
    const id = await made(w);
    const before = await readFile(w.revisionFile(id, 1));
    await revise(w, id, 1);
    await revise(w, id, 2, "third");
    await w.store.abandon(id, { by: OWNER });
    expect((await readFile(w.revisionFile(id, 1))).equals(before)).toBe(true);
  });

  it("takes a draft back to draft from in-review and approved, and refuses a change once published or abandoned", async () => {
    for (const state of ["in-review", "approved"] as const) {
      const w = await world();
      const id = await made(w);
      await plantState(w, id, state);
      w.clock.advance(5_000);
      const { draft, revision } = await revise(w, id, 1);
      expect(draft).toMatchObject({ state: "draft", stateAt: revision.at, stateBy: SESSION });
      expect(await w.store.get(id)).toEqual(draft);
    }
    for (const state of ["published", "abandoned"] as const) {
      const w = await world();
      const id = await made(w);
      await plantState(w, id, state);
      const before = await tree(w.dir);
      await expect(revise(w, id, 1)).rejects.toThrow(`is ${state} and takes no new revision`);
      await expect(w.store.abandon(id, { by: OWNER })).rejects.toThrow(`is ${state} and cannot be abandoned`);
      expect(await tree(w.dir)).toEqual(before);
    }
  });

  it("writes nothing for equal content and keeps approved, but refuses an old base even then", async () => {
    const w = await world();
    const id = await made(w, 2);
    await plantState(w, id, "approved");
    const before = await tree(w.dir);
    const same = await revise(w, id, 2, "title 2");
    expect(same.created).toBe(false);
    expect(same.draft.state).toBe("approved");
    expect(same.revision).toEqual(await w.store.revision(id, 2));
    await expect(revise(w, id, 1, "title 2")).rejects.toThrow(/newest revision .* is 2/);
    expect(await tree(w.dir)).toEqual(before);
  });

  it("lets only the owner abandon a draft, from draft, in-review and approved", async () => {
    for (const state of ["draft", "in-review", "approved"] as const) {
      const w = await world();
      const id = await made(w);
      await plantState(w, id, state);
      const before = await tree(w.dir);
      await expect(w.store.abandon(id, { by: SESSION })).rejects.toThrow("only the owner abandons a draft");
      expect(await tree(w.dir)).toEqual(before);
      w.clock.advance(1_000);
      const draft = await w.store.abandon(id, { by: OWNER });
      expect(draft).toMatchObject({ state: "abandoned", stateBy: OWNER, stateAt: new Date(w.clock.now()).toISOString() });
      expect(await w.store.get(id)).toEqual(draft);
    }
  });

  it("keeps 1,000 revisions and refuses the next, naming the way on", async () => {
    const w = await world();
    const id = await made(w);
    const { hash: _hash, ...one } = await w.store.revision(id);
    const plant = async (count: number) => {
      const newest = { ...one, number: count, base: count - 1 };
      const revision: DraftRevision = { ...newest, hash: revisionHash(newest) };
      await writeFile(w.revisionFile(id, count), JSON.stringify(revision));
      await editJson(w.draftFile(id), (d) => {
        d.revisions = times(count, (i) => ({ number: i + 1, hash: revision.hash, author: one.author, at: one.at, summary: one.summary }));
      });
    };
    await plant(999);
    expect((await revise(w, id, 999)).revision.number).toBe(1_000);
    const before = await tree(w.dir);
    await expect(revise(w, id, 1_000, "one more")).rejects.toThrow(/1000 revisions.*abandon it and start a new one/);
    expect((await revise(w, id, 1_000)).created).toBe(false);
    expect(await tree(w.dir)).toEqual(before);
  });

  it("refuses the newest revision once one character of it or of its entry changed, and writes nothing", async () => {
    const edits: ReadonlyArray<readonly ["revision" | "draft", (value: Record<string, unknown>) => void]> = [
      ["revision", (r) => void ((r.content as DraftContent).title = "title 4")],
      ["revision", (r) => void (r.summary = "change 4")],
      ["draft", (d) => void ((d as unknown as Draft).revisions[2]!.hash = "0".repeat(64))],
      ["draft", (d) => void ((d as unknown as Draft).revisions[2]!.summary = "change 4")],
      ["draft", (d) => void ((d as unknown as Draft).revisions[2]!.author = { kind: "session", session: "klyro-author-2" })],
    ];
    for (const [which, edit] of edits) {
      const w = await world();
      const id = await made(w, 3);
      await editJson(which === "revision" ? w.revisionFile(id, 3) : w.draftFile(id), edit);
      const before = await tree(w.dir);
      for (const work of [() => w.store.revision(id), () => revise(w, id, 3)]) {
        const message = await messageOf(work());
        expect(message, edit.toString()).toContain(w.revisionFile(id, 3));
        if (which === "draft") expect(message).toContain(w.draftFile(id));
      }
      expect(await tree(w.dir)).toEqual(before);
    }
  });

  it("shows damage in an old revision only when that one is read", async () => {
    const w = await world();
    const id = await made(w, 3);
    await editJson(w.revisionFile(id, 1), (r) => void (r.summary = "change 4"));
    await expect(w.store.revision(id, 1)).rejects.toThrow(w.revisionFile(id, 1));
    expect((await w.store.revision(id)).number).toBe(3);
    expect((await w.store.get(id)).id).toBe(id);
    expect(await w.store.list()).toMatchObject({ drafts: [{ id }], problems: [] });
  });

  it("refuses a missing revision, another draft's file and another revision's file", async () => {
    const w = await world();
    const [id, other] = [await made(w, 2), await made(w, 2)];
    const file = w.revisionFile(id, 2);
    await writeFile(file, await readFile(w.revisionFile(other, 2)));
    await expect(w.store.revision(id)).rejects.toThrow(`${file} is damaged: draft: is another draft's`);
    await writeFile(file, await readFile(w.revisionFile(id, 1)));
    await expect(w.store.revision(id)).rejects.toThrow(`${file} is damaged: number: is another revision's`);
    await writeFile(w.draftFile(id), await readFile(w.draftFile(other)));
    await expect(w.store.get(id)).rejects.toThrow(`${w.draftFile(id)} is damaged: id: is another draft's`);
    await editJson(w.draftFile(id), (d) => void (d.id = id));
    await rm(file);
    await expect(w.store.revision(id)).rejects.toThrow(`${file} is damaged: it is missing`);
  });

  it("names both versions of a file a newer Klyro wrote, and never calls it damaged", async () => {
    const w = await world();
    const id = await made(w);
    await editJson(w.revisionFile(id, 1), (r) => Object.assign(r, { version: 2, later: true }));
    const refused = await w.store.revision(id).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(DraftVersionError);
    expect((refused as Error).message).toMatch(/revisions\/1\.json has version 2, and this Klyro reads version 1/);
    expect((refused as Error).message).toMatch(/update Klyro/);
    // No Klyro ever wrote these, so an update would not help.
    for (const version of [0, -1, 0.5]) {
      await editJson(w.revisionFile(id, 1), (r) => Object.assign(r, { version }));
      const message = await messageOf(w.store.revision(id));
      expect(message).toContain(`has version ${version}, and this Klyro reads version 1; no Klyro writes that version; restore the file from a copy`);
      expect(message).not.toMatch(/update Klyro/);
    }
    await editJson(w.draftFile(id), (d) => void (d.version = 2));
    await expect(w.store.get(id)).rejects.toThrow(DraftVersionError);
    await expect(w.store.get(id)).rejects.toThrow(/draft\.json has version 2, and this Klyro reads version 1/);
  });

  it("leaves a draft as it was when draft.json cannot be written, and the next change takes that number", async () => {
    const w = await world();
    const id = await made(w);
    const before = await w.store.get(id);
    disk.failOn = "draft.json";
    await expect(revise(w, id, 1, "lost")).rejects.toThrow("disk full");
    disk.failOn = undefined;
    expect(await readdir(join(w.dir, id, "revisions"))).toContain("2.json");
    expect(await w.store.get(id)).toEqual(before);
    expect((await w.store.revision(id)).number).toBe(1);
    const next = await revise(w, id, 1, "kept");
    expect(next.revision.number).toBe(2);
    expect((await w.store.revision(id, 2)).content.title).toBe("kept");
  });

  it("knows no draft whose create never finished", async () => {
    const w = await world(() => "dr-0000000a");
    disk.failOn = "draft.json";
    await expect(made(w)).rejects.toThrow("disk full");
    disk.failOn = undefined;
    const id = "dr-0000000a";
    expect(await readdir(w.dir)).toContain(id);
    expect(await w.store.list()).toEqual({ drafts: [], problems: [] });
    for (const work of [() => w.store.get(id), () => w.store.revision(id), () => revise(w, id, 1), () => w.store.abandon(id, { by: OWNER })]) await expect(work()).rejects.toThrow(DraftNotFoundError);
  });

  it("draws another id while one is in use", async () => {
    const ids = ["dr-0000000a", "dr-0000000a", "dr-0000000b"];
    const w = await world(() => ids.shift() ?? "none left");
    expect(await made(w)).toBe("dr-0000000a");
    const before = await tree(join(w.dir, "dr-0000000a"));
    expect(await made(w)).toBe("dr-0000000b");
    expect(await tree(join(w.dir, "dr-0000000a"))).toEqual(before);
  });

  it("refuses an id source that gives no draft id, and makes no folder for it", async () => {
    for (const id of ["../x", "", "none left"]) {
      const w = await world(() => id);
      await expect(made(w), id).rejects.toThrow(/not a draft id/);
      expect(await readdir(w.stateDir)).toEqual(["drafts"]);
      expect(await readdir(w.dir)).toEqual([]);
    }
  });

  it("refuses what is no draft id, and an unknown one as not found, and makes no file or folder", async () => {
    const w = await world();
    const calls = (id: string) => [() => w.store.get(id), () => w.store.revision(id), () => w.store.revision(id, 1), () => revise(w, id, 1), () => w.store.abandon(id, { by: OWNER })];
    for (const id of ["../x", "dr-", "DR-00000000", ""]) for (const work of calls(id)) await expect(work(), id).rejects.toThrow(/not a draft id/);
    for (const work of calls("dr-00000000")) await expect(work()).rejects.toThrow(DraftNotFoundError);
    expect(await readdir(w.stateDir)).toEqual([]);
  });

  it("keeps its folders and files owner-only", async () => {
    const w = await world();
    const id = await made(w, 2);
    const mode = async (path: string) => (await stat(path)).mode & 0o777;
    for (const dir of [w.dir, join(w.dir, id), join(w.dir, id, "revisions")]) expect(await mode(dir), dir).toBe(0o700);
    for (const file of [w.draftFile(id), w.revisionFile(id, 1), w.revisionFile(id, 2)]) expect(await mode(file), file).toBe(0o600);
  });

  it("lists the drafts it can read, oldest first, and one problem for each it cannot", async () => {
    const ids = ["dr-0000000c", "dr-0000000b", "dr-0000000a"];
    const w = await world(() => ids.shift() ?? "none left");
    expect(await w.store.list()).toEqual({ drafts: [], problems: [] });
    expect(await readdir(w.stateDir)).toEqual([]);
    for (let i = 0; i < 3; i += 1) {
      await made(w);
      w.clock.advance(1_000);
    }
    await writeFile(w.draftFile("dr-0000000b"), `{"title": "${MARKER}`);
    await writeFile(join(w.dir, "notes.txt"), "not a draft");
    const { drafts, problems: broken } = await w.store.list();
    expect(drafts.map((d) => d.id)).toEqual(["dr-0000000c", "dr-0000000a"]);
    expect(broken).toHaveLength(1);
    expect(broken[0]).toEqual({ draft: "dr-0000000b", problem: expect.stringContaining(w.draftFile("dr-0000000b")) });
    expect(broken[0]?.problem).not.toContain("\n");
  });

  it("never repeats a refused value, an unknown key's name or a piece of a broken file", async () => {
    const w = await world();
    const id = await made(w);
    const create = (value: unknown) => messageOf(w.store.create(value as DraftContent, { author: OWNER, summary: "s" }));
    const evidence = (change: object) => content({ evidence: [{ ...EVIDENCE, ...change }] });
    const cases: ReadonlyArray<readonly [string, string]> = [
      [await create(content({ title: `${MARKER}\n` })), "title: must be one line"],
      [await create(content({ objective: MARKER + x(4_000) })), "objective: Too big"],
      [await create({ ...EMPTY, [MARKER]: 1 }), "content: unknown key"],
      [await create(content({ tickets: [{ ...TICKET, [MARKER]: 1 } as DraftTicket] })), "tickets.0: unknown key"],
      [await create(content({ tickets: [ticket({ id: MARKER })] })), "tickets.0.id: must be a lowercase letter"],
      [await create(content({ repositories: [MARKER] })), "repositories.0: must be a repository"],
      [await create(content({ requirements: MARKER as never })), "requirements: Invalid input"],
      [await create(evidence({ commit: MARKER })), "evidence.0.commit: must be 40"],
      [await create(evidence({ path: `/${MARKER}` })), "evidence.0.path: must be a relative path"],
      [await messageOf(w.store.create(EMPTY, { author: { kind: MARKER } as never, summary: "s" })), "author"],
      [await messageOf(w.store.create(EMPTY, { author: OWNER, summary: `${MARKER}\n` })), "summary: must be one line"],
      [await messageOf(w.store.abandon(id, { by: { kind: MARKER } as never })), "by"],
      [await messageOf(revise(w, id, MARKER as never)), "newest revision"],
      [await messageOf(w.store.get(MARKER)), "not a draft id"],
    ];
    for (const [message, rule] of cases) {
      expect(message).toContain(rule);
      expect(message).not.toContain(MARKER);
    }
    for (const broken of [MARKER, `{"${MARKER}": 1`, `{"version":1,"${MARKER}":1}`, `"${MARKER}"`]) {
      await writeFile(w.revisionFile(id, 1), broken);
      const revision = await messageOf(w.store.revision(id));
      expect(revision).toContain(w.revisionFile(id, 1));
      const good = await readFile(w.draftFile(id));
      await writeFile(w.draftFile(id), broken);
      const draft = await messageOf(w.store.get(id));
      expect(draft).toContain(w.draftFile(id));
      for (const text of [revision, draft, ...(await w.store.list()).problems.map(({ problem }) => problem)]) expect(text).not.toContain(MARKER);
      await writeFile(w.draftFile(id), good);
    }
  });

  it("reports a file it may not read by its name, not as a missing draft", async () => {
    const w = await world();
    const id = "dr-0000000a";
    // A folder in the file's place cannot be read as a file, whoever runs the test.
    await mkdir(w.draftFile(id), { recursive: true });
    await expect(w.store.get(id)).rejects.toThrow(`${w.draftFile(id)} could not be read (EISDIR)`);
    expect((await w.store.list()).problems).toHaveLength(1);
    expect(dirname(w.draftFile(id))).toBe(join(w.dir, id));
  });
});

describe("draft states", () => {
  it("move exactly as SPEC.md's table says", async () => {
    const spec = unwrap(await readFile(join(import.meta.dirname, "..", "SPEC.md"), "utf8"));
    const table = spec.slice(spec.indexOf("### Draft states"), spec.indexOf("### The conversation"));
    const names = (cell: string) => [...cell.matchAll(/`([a-z-]+)`/g)].map((m) => m[1] as string);
    const inSpec = new Set<string>();
    for (const row of table.split("\n").filter((l) => l.startsWith("| `"))) {
      const [, from = "", to = ""] = row.split("|");
      for (const a of names(from)) for (const b of names(to)) inSpec.add(`${a} ${b}`);
    }
    const literal = ["draft in-review", "draft abandoned", "in-review draft", "in-review approved", "in-review abandoned", "approved draft", "approved published", "approved abandoned"];
    expect([...inSpec].sort()).toEqual([...literal].sort());
    for (const from of DRAFT_STATES) {
      for (const to of DRAFT_STATES) {
        expect(canMove(from, to), `${from} to ${to}`).toBe(inSpec.has(`${from} ${to}`));
        expect(DRAFT_MOVES[from].includes(to)).toBe(inSpec.has(`${from} ${to}`));
      }
    }
  });

  it("credit Klyro only with published, and never with a revision", async () => {
    const w = await world();
    const id = await made(w);
    const draft = await w.store.get(id);
    for (const state of DRAFT_STATES) {
      const read = draftSchema.safeParse({ ...draft, state, stateBy: { kind: "klyro" } });
      expect(read.success, state).toBe(state === "published");
    }
    await editJson(w.draftFile(id), (d) => Object.assign(d, { state: "published", stateBy: { kind: "klyro" } }));
    expect((await w.store.get(id)).stateBy).toEqual({ kind: "klyro" });
    const revision = await w.store.revision(id);
    expect(revisionSchema.safeParse({ ...revision, author: { kind: "klyro" } }).success).toBe(false);
    await expect(w.store.create(EMPTY, { author: { kind: "klyro" } as never, summary: "s" })).rejects.toThrow(/must be the owner or a session/);
  });
});

describe("a draft's content", () => {
  const decision = (change: object = {}) => ({ decision: "d", reason: "r", alternatives: [], ...change });
  const evidence = (change: object = {}) => ({ ...EVIDENCE, ...change });
  const id = (i: number) => `id-${i}`;
  /** Each limit: a content with a length of `n`, and the largest `n` allowed. */
  const LIMITS: ReadonlyArray<readonly [string, number, (n: number) => unknown]> = [
    ["title", 200, (n) => content({ title: x(n) })],
    ["objective", 4_000, (n) => content({ objective: x(n) })],
    ["background", 20_000, (n) => content({ background: x(n) })],
    ["approach", 20_000, (n) => content({ approach: x(n) })],
    ["requirements", 100, (n) => content({ requirements: times(n, (i) => ({ id: id(i), text: "t" })) })],
    ["requirements.0.id", 40, (n) => content({ requirements: [{ id: x(n), text: "t" }] })],
    ["requirements.0.text", 1_000, (n) => content({ requirements: [{ id: "a", text: x(n) }] })],
    ["nonGoals", 50, (n) => content({ nonGoals: times(n, () => "t") })],
    ["nonGoals.0", 1_000, (n) => content({ nonGoals: [x(n)] })],
    ["assumptions", 50, (n) => content({ assumptions: times(n, () => "t") })],
    ["assumptions.0", 1_000, (n) => content({ assumptions: [x(n)] })],
    ["repositories", 20, (n) => content({ repositories: times(n, (i) => `o/r${i}`) })],
    ["references", 20, (n) => content({ references: times(n, (i) => `o/r${i}`) })],
    ["references", 20, (n) => content({ repositories: times(12, (i) => `o/r${i}`), references: times(n - 12, (i) => `o/s${i}`) })],
    ["decisions", 50, (n) => content({ decisions: times(n, () => decision()) })],
    ["decisions.0.decision", 1_000, (n) => content({ decisions: [decision({ decision: x(n) })] })],
    ["decisions.0.reason", 1_000, (n) => content({ decisions: [decision({ reason: x(n) })] })],
    ["decisions.0.alternatives", 10, (n) => content({ decisions: [decision({ alternatives: times(n, () => ({ option: "o", whyNot: "w" })) })] })],
    ["decisions.0.alternatives.0.option", 1_000, (n) => content({ decisions: [decision({ alternatives: [{ option: x(n), whyNot: "w" }] })] })],
    ["decisions.0.alternatives.0.whyNot", 1_000, (n) => content({ decisions: [decision({ alternatives: [{ option: "o", whyNot: x(n) }] })] })],
    ["risks", 50, (n) => content({ risks: times(n, () => ({ risk: "r", mitigation: "" })) })],
    ["risks.0.risk", 1_000, (n) => content({ risks: [{ risk: x(n), mitigation: "" }] })],
    ["risks.0.mitigation", 1_000, (n) => content({ risks: [{ risk: "r", mitigation: x(n) }] })],
    ["openQuestions", 50, (n) => content({ openQuestions: times(n, () => ({ question: "q", blocking: false })) })],
    ["openQuestions.0.question", 1_000, (n) => content({ openQuestions: [{ question: x(n), blocking: false }] })],
    ["evidence", 100, (n) => content({ evidence: times(n, () => evidence()) })],
    ["evidence.0.path", 500, (n) => content({ evidence: [evidence({ path: x(n) })] })],
    ["evidence.0.note", 500, (n) => content({ evidence: [evidence({ note: x(n) })] })],
    ["tickets", 100, (n) => content({ tickets: times(n, (i) => ticket({ id: id(i) })) })],
    ["tickets.0.id", 40, (n) => content({ tickets: [ticket({ id: x(n) })] })],
    ["tickets.0.title", 200, (n) => content({ tickets: [ticket({ title: x(n) })] })],
    ["tickets.0.problem", 8_000, (n) => content({ tickets: [ticket({ problem: x(n) })] })],
    ["tickets.0.outcome", 4_000, (n) => content({ tickets: [ticket({ outcome: x(n) })] })],
    ["tickets.0.acceptance", 30, (n) => content({ tickets: [ticket({ acceptance: times(n, () => "t") })] })],
    ["tickets.0.acceptance.0", 1_000, (n) => content({ tickets: [ticket({ acceptance: [x(n)] })] })],
    ["tickets.0.outOfScope", 20, (n) => content({ tickets: [ticket({ outOfScope: times(n, () => "t") })] })],
    ["tickets.0.outOfScope.0", 500, (n) => content({ tickets: [ticket({ outOfScope: [x(n)] })] })],
    ["tickets.0.covers", 100, (n) => content({ tickets: [ticket({ covers: times(n, id) })] })],
    ["tickets.0.dependsOn", 99, (n) => content({ tickets: [ticket({ dependsOn: times(n, id) })] })],
  ];

  it.each(LIMITS)("takes %s at its limit of %i and refuses one more", (path, limit, make) => {
    expect(problems(make(limit))).toEqual([]);
    const refused = problems(make(limit + 1));
    expect(refused).toHaveLength(1);
    expect(refused[0]?.startsWith(`${path}: `), refused[0]).toBe(true);
  });

  it("refuses an empty text where one is needed", () => {
    const needed: ReadonlyArray<readonly [string, unknown]> = [
      ["title", content({ title: "" })],
      ["requirements.0.text", content({ requirements: [{ id: "a", text: "" }] })],
      ["nonGoals.0", content({ nonGoals: [""] })],
      ["assumptions.0", content({ assumptions: [""] })],
      ["decisions.0.decision", content({ decisions: [decision({ decision: "" })] })],
      ["decisions.0.reason", content({ decisions: [decision({ reason: "" })] })],
      ["decisions.0.alternatives.0.option", content({ decisions: [decision({ alternatives: [{ option: "", whyNot: "w" }] })] })],
      ["decisions.0.alternatives.0.whyNot", content({ decisions: [decision({ alternatives: [{ option: "o", whyNot: "" }] })] })],
      ["risks.0.risk", content({ risks: [{ risk: "", mitigation: "" }] })],
      ["openQuestions.0.question", content({ openQuestions: [{ question: "", blocking: true }] })],
      ["evidence.0.path", content({ evidence: [evidence({ path: "" })] })],
      ["tickets.0.title", content({ tickets: [ticket({ title: "" })] })],
      ["tickets.0.acceptance.0", content({ tickets: [ticket({ acceptance: [""] })] })],
      ["tickets.0.outOfScope.0", content({ tickets: [ticket({ outOfScope: [""] })] })],
    ];
    for (const [path, value] of needed) expect(problems(value).some((p) => p.startsWith(`${path}: `)), path).toBe(true);
    for (const line of [0, -1, 1.5, undefined]) expect(problems(content({ evidence: [evidence({ line }) as never] })), String(line)).toHaveLength(1);
    expect(problems(content({ evidence: [evidence({ line: 1 })] }))).toEqual([]);
    const { objective: _objective, ...missing } = EMPTY;
    expect(problems(missing)).toHaveLength(1);
  });

  it("holds 20,000 characters in one ticket and 40,000 outside the tickets, ids and repositories counted", () => {
    // `store` and `o/r` and the title are 9 characters of the ticket.
    const heavy = (rest: number) => content({ tickets: [ticket({ problem: x(8_000), outcome: x(4_000), acceptance: times(7, () => x(1_000)), outOfScope: [x(500), x(rest)] })] });
    expect(problems(heavy(491))).toEqual([]);
    expect(problems(heavy(492))).toEqual(["tickets.0: the texts of one ticket must add up to at most 20000 characters"]);
    // The title is 7 characters, a requirement's id 1.
    const wide = (rest: number) => content({ background: x(20_000), approach: x(19_000), requirements: [{ id: "a", text: x(rest) }], tickets: [ticket({ problem: x(8_000) })] });
    expect(problems(wide(992))).toEqual([]);
    expect(problems(wide(993))).toEqual([": the texts outside tickets must add up to at most 40000 characters"]);
  });

  it("takes at most 1 MiB as canonical JSON in UTF-8", () => {
    // Three bytes a character: 43 tickets with 8,000 of them each come close to the limit.
    const wide = times(43, (i) => ticket({ id: id(i), problem: "\u20ac".repeat(8_000) }));
    const make = (extra: number) => content({ tickets: [...wide, ...times(3, (i) => ticket({ id: `pad-${i}`, problem: x(Math.min(8_000, Math.max(0, extra - i * 8_000))) }))] });
    const size = (value: unknown) => Buffer.byteLength(canonicalJson(value), "utf8");
    const room = 1024 * 1024 - size(make(0));
    expect(room).toBeGreaterThan(0);
    expect(room).toBeLessThan(24_000);
    expect(size(make(room))).toBe(1024 * 1024);
    expect(problems(make(room))).toEqual([]);
    expect(problems(make(room + 1))).toEqual([": the content must take at most 1 MiB as canonical JSON"]);
  });

  it("refuses unknown keys, bad repositories, bad evidence paths and a short commit", () => {
    expect(problems({ ...EMPTY, extra: 1 })).toHaveLength(1);
    expect(problems(JSON.parse(`{"__proto__": {}, ${JSON.stringify(EMPTY).slice(1)}`))).toHaveLength(1);
    expect(problems(content({ tickets: [{ ...TICKET, extra: 1 } as DraftTicket] }))).toHaveLength(1);
    expect(problems(content({ evidence: [evidence({ extra: 1 })] }))).toHaveLength(1);
    expect(problems(content({ repositories: ["owner/.."] }))).toEqual(["repositories.0: must be a repository as owner/repo"]);
    expect(problems(content({ tickets: [ticket({ repository: "owner/.." })] }))).toEqual(["tickets.0.repository: must be a repository as owner/repo"]);
    expect(problems(content({ repositories: ["Owner/Repo", "owner/repo"] }))).toEqual(["repositories: must not name a repository twice, in any letter case"]);
    for (const path of ["/etc/x", "a/../b", "a//b", "a\\b", "./a", "a/", "a\nb"]) expect(problems(content({ evidence: [evidence({ path })] })), path).toHaveLength(1);
    for (const commit of ["a".repeat(39), "a".repeat(41), "A".repeat(40)]) expect(problems(content({ evidence: [evidence({ commit })] })), commit).toHaveLength(1);
    // A value of the wrong type is refused, never thrown on.
    for (const key of Object.keys(EMPTY)) for (const bad of [null, 5, [null], [5], [[]], {}]) expect(problems({ ...EMPTY, [key]: bad }).length, key).toBeGreaterThan(0);
    for (const bad of [null, 5, "x", [], undefined]) expect(problems(bad)).toHaveLength(1);
  });

  it("refuses a repository twice across both lists, a bad reference and no list of references, each at its field and without the value", () => {
    const twice = "must not name a repository twice, in any letter case";
    expect(problems(content({ references: ["owner/.."] }))).toEqual(["references.0: must be a repository as owner/repo"]);
    expect(problems(content({ references: ["Owner/Repo", "owner/repo"] }))).toEqual([`references: ${twice}`]);
    expect(problems(content({ repositories: ["Owner/Repo"], references: ["o/other", "owner/repo"] }))).toEqual(["references: must not name one of repositories, in any letter case"]);
    // What is wrong within `repositories` alone is not said of the references too.
    expect(problems(content({ repositories: ["Owner/Repo", "owner/repo"], references: ["o/other"] }))).toEqual([`repositories: ${twice}`]);
    expect(problems(content({ repositories: times(21, (i) => `o/r${i}`), references: ["o/other"] })).map((p) => p.split(":")[0])).toEqual(["repositories"]);
    const { references: _references, ...without } = EMPTY;
    expect(problems(without).map((p) => p.split(":")[0])).toEqual(["references"]);
  });

  it("leaves repeated ids, unknown ids and empty lists to the checks before a review", () => {
    expect(problems(EMPTY)).toEqual([]);
    expect(problems(content({ tickets: [ticket({ dependsOn: ["nowhere"], covers: ["nothing"] }), ticket()] }))).toEqual([]);
  });

  it("refuses a line break in a title, a summary and a session name", async () => {
    const w = await world();
    for (const end of ["\n", "\r", "\u2028"]) {
      const text = `a${end}b`;
      expect(problems(content({ title: text }))).toEqual(["title: must be one line"]);
      expect(problems(content({ tickets: [ticket({ title: text })] }))).toEqual(["tickets.0.title: must be one line"]);
      expect(problems(content({ objective: text }))).toEqual([]);
      await expect(w.store.create(EMPTY, { author: OWNER, summary: text })).rejects.toThrow("summary: must be one line");
      await expect(w.store.create(EMPTY, { author: { kind: "session", session: text }, summary: "s" })).rejects.toThrow("author.session: must be one line");
    }
    expect(await readdir(w.stateDir)).toEqual([]);
  });

  it("limits a summary to 200 characters and a session name to 120", async () => {
    const w = await world();
    const create = (summary: string, session: string) => w.store.create(EMPTY, { author: { kind: "session", session }, summary });
    expect((await create(x(200), x(120))).created).toBe(true);
    await expect(create(x(201), "s")).rejects.toThrow(DraftError);
    await expect(create("s", x(121))).rejects.toThrow(DraftError);
    for (const [summary, session] of [["", "s"], ["s", ""]] as const) await expect(create(summary, session)).rejects.toThrow(DraftError);
  });
});

describe("draftMarkdown", () => {
  const print = async (value: DraftContent, summary = "full-summary", author: DraftAuthor = { kind: "session", session: "full-session" }) => {
    const w = await world();
    const { revision } = await w.store.create(value, { author, summary });
    return { revision, text: draftMarkdown(revision) };
  };

  /** The text split by CommonMark's rule for backtick fences: what stands in a block, and the rest. */
  function split(text: string): { inside: string[]; outside: string[] } {
    const inside: string[] = [];
    const outside: string[] = [];
    let fence = "";
    for (const line of text.split("\n")) {
      const run = /^ {0,3}(`{3,})\s*$/.exec(line)?.[1] ?? "";
      if (fence === "" && run !== "") fence = run;
      else if (fence !== "" && run.length >= fence.length) fence = "";
      else (fence === "" ? outside : inside).push(line);
    }
    expect(fence).toBe("");
    return { inside, outside };
  }

  it("holds every text of a full draft, and the revision's own record", async () => {
    const { revision, text } = await print(FULL);
    const { inside, outside } = split(text);
    const strings: string[] = [];
    JSON.stringify(FULL, (_key, value: unknown) => {
      if (typeof value === "string" && value !== "") strings.push(...value.split("\n"));
      return value;
    });
    for (const s of strings) expect(inside.includes(s) || outside.some((l) => l.includes(s)), s).toBe(true);
    for (const s of ["full-summary", "full-session"]) expect(inside).toContain(s);
    for (const s of [revision.draft, revision.hash, revision.at, "revision 1", "4711", "Blocking: yes"]) expect(outside.join("\n")).toContain(s);
    // Outside the blocks stand Klyro's words, ids, numbers and the revision's record only.
    expect(outside.join("\n")).not.toContain("full-");
    for (const field of ["Title", "Objective", "Background", "Approach", "Requirements", "Non-goals", "Assumptions", "Repositories", "Repositories only read", "Decisions", "Risks", "Open questions", "Evidence", "Tickets"]) expect(outside).toContain(`## ${field}`);
    const empty = (await print(EMPTY, "s", OWNER)).text;
    expect(empty).toContain("Author: the owner");
    expect(empty).toContain("## Repositories only read\n\nNone.\n");
  });

  it("keeps a text that poses as Markdown in a block it cannot close, and shows hidden characters", async () => {
    const texts = ["## Tickets", "<!--", "![x](https://example.com/x.png)", "`".repeat(10)];
    const link = "[title](https://example.com)";
    const { text } = await print(content({ title: link, background: texts.join("\n"), objective: `a${RLO}b` }), link);
    const { inside, outside } = split(text);
    for (const line of [...texts.filter((t) => !t.startsWith("`")), link]) {
      expect(inside, line).toContain(line);
      if (line !== "## Tickets") expect(outside, line).not.toContain(line);
    }
    expect(outside.filter((l) => l === "## Tickets")).toHaveLength(1);
    expect(text).toContain(["`".repeat(11), ...texts, "`".repeat(11)].join("\n"));
    expect(text).toContain("a\\u202eb");
    expect(text).not.toContain(RLO);
  });
});

describe("draftDiff", () => {
  /** FULL with one field changed, for each field. */
  const CHANGES: DraftContent = {
    ...FULL,
    title: "new",
    objective: "new",
    background: "new",
    approach: "new",
    requirements: [{ id: "req-one", text: "new" }, FULL.requirements[1]!],
    nonGoals: ["new"],
    assumptions: ["new"],
    repositories: ["new/new"],
    references: ["new/read"],
    decisions: [{ ...FULL.decisions[0]!, alternatives: [{ option: "full-option", whyNot: "new" }] }],
    risks: [{ risk: "full-risk", mitigation: "new" }],
    openQuestions: [{ question: "full-question", blocking: false }],
    evidence: [{ ...FULL.evidence[0]!, line: 8 }],
    tickets: [FULL.tickets[0]!, ticket({ id: "ticket-two", problem: "new" })],
  };

  it("names the one field that changed, and says nothing of equal contents", () => {
    expect(draftDiff(FULL, structuredClone(FULL))).toEqual([]);
    for (const field of Object.keys(FULL) as Array<keyof DraftContent>) {
      const lines = draftDiff(FULL, { ...FULL, [field]: CHANGES[field] });
      const heads = lines.filter((l) => !/^[-+] /.test(l));
      expect(heads, field).toEqual([field === "tickets" ? "ticket ticket-two: problem" : field]);
      expect(lines.some((l) => l.startsWith("+ ")), field).toBe(true);
    }
    expect(draftDiff(FULL, { ...FULL, approach: "full-approach\nnew" })).toEqual(["approach", "- full-approach", "- full-approach-2", "+ full-approach", "+ new"]);
    expect(draftDiff(FULL, { ...FULL, nonGoals: ["full-non-goal", "new"] })).toEqual(["nonGoals", "- * full-non-goal-2", "+ * new"]);
  });

  it("shows a repository that moved from one list to the other", () => {
    const [moved, ...kept] = FULL.references as [string, ...string[]];
    expect(draftDiff(FULL, { ...FULL, repositories: [...FULL.repositories, moved], references: kept })).toEqual(["repositories", `+ * ${moved}`, "references", `- * ${moved}`]);
  });

  it("says when only a list's order changed, and when it changed too", () => {
    const back = [...FULL.nonGoals].reverse();
    expect(draftDiff(FULL, { ...FULL, nonGoals: back })).toEqual(["nonGoals: only the order changed"]);
    expect(draftDiff(FULL, { ...FULL, nonGoals: [...back, "new"] })).toEqual(["nonGoals: the order changed too", "+ * new"]);
    expect(draftDiff(FULL, { ...FULL, tickets: [...FULL.tickets].reverse() })).toEqual(["tickets: the order changed"]);
    expect(draftDiff(content({ nonGoals: ["a"] }), content({ nonGoals: ["a", "a"] }))).toEqual(["nonGoals", "+ * a"]);
  });

  it("names the ticket and its field that changed, and a ticket added or removed", () => {
    const old = FULL.tickets[0]!;
    const next: DraftTicket = { id: "ticket-new", repository: "new/new", title: "new", problem: "new", outcome: "new", acceptance: ["new"], outOfScope: ["new"], covers: ["new"], dependsOn: ["new"] };
    for (const key of Object.keys(old) as Array<keyof DraftTicket>) {
      const heads = draftDiff(content({ tickets: [old] }), content({ tickets: [{ ...old, [key]: next[key] }] })).filter((l) => !/^[-+] /.test(l));
      expect(heads, key).toEqual(key === "id" ? ["ticket ticket-one: removed", "ticket ticket-new: added"] : [`ticket ticket-one: ${key}`]);
    }
    const added = draftDiff(content(), content({ tickets: [old] }));
    expect(added[0]).toBe("ticket ticket-one: added");
    expect(added).toContain("+ problem: full-problem");
    expect(draftDiff(content({ tickets: [old] }), content())[0]).toBe("ticket ticket-one: removed");
  });

  it("shows a change in either of two tickets of one id", () => {
    const pair = [ticket({ problem: "one" }), ticket({ problem: "two" })];
    for (const i of [0, 1]) {
      const changed = pair.map((t, j) => (i === j ? { ...t, problem: "new" } : t));
      const lines = draftDiff(content({ tickets: pair }), content({ tickets: changed }));
      expect(lines[0]).toBe("tickets");
      for (const part of ["- * id: store", `-   problem: ${i === 0 ? "one" : "two"}`, "+   problem: new"]) expect(lines).toContain(part);
    }
  });

  it("escapes hidden characters, and lets no line of a text pose as a key, an item or a field", () => {
    const lines = draftDiff(content(), content({ objective: `a${RLO}b\ntickets`, risks: [{ risk: "r\nmitigation: none\n* risk: s", mitigation: "m" }] }));
    expect(lines).toEqual(["objective", "- ", "+ a\\u202eb", "+ tickets", "risks", "+ * risk: r", "+     mitigation: none", "+     * risk: s", "+   mitigation: m"]);
  });
});
