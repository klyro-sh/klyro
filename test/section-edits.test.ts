/** What the owner sees of an edit of an approved section made with their login, and how they settle it (klyro-sh/klyro#1212). */
import { createHash } from "node:crypto";
import { chmod, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { ActivityLog } from "../src/activity-log.js";
import { buildProgram } from "../src/cli.js";
import { configSchema } from "../src/config.js";
import { type ContextDeps, activityLog, createWebViews, draftsService } from "../src/context.js";
import type { Inbox } from "../src/decisions/inbox.js";
import { type DraftAuthor, type DraftContent, opensIssue, stepKind } from "../src/drafts/model.js";
import { publishSteps } from "../src/drafts/publish-steps.js";
import { MAX_EDIT_NUMBER } from "../src/drafts/shared-rules.js";
import { DraftStore } from "../src/drafts/store.js";
import { DRAFT_OWNER_ONLY } from "../src/owner-only.js";
import { parseTicketRef } from "../src/refs.js";
import { DEFAULT_SWITCHES, type TrackEntry } from "../src/tracks/registry.js";
import { API_PREFIX } from "../src/web/api.js";
import { nowSchema } from "../src/web/schemas.js";
import { dispatch, type Handling, localhostHandlers, recordingOf } from "../src/web/server.js";
import { WebViews } from "../src/web/views.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const OWNER: DraftAuthor = { kind: "owner" };
const MARKER = "A-TEXT-OF-THE-TICKET";
const EDITED = "2026-12-30T02:00:00Z";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const URL_A = "https://github.com/o/r/issues/2";
const UNTIL = "2026-12-30 02:00:00 UTC";

const ticket = (id: string) => ({ id, repository: "o/r", title: MARKER, problem: id, outcome: "", acceptance: [], outOfScope: [], covers: [], dependsOn: [] });
const CONTENT: DraftContent = {
  title: MARKER, objective: "", background: "", approach: "", requirements: [], nonGoals: [], assumptions: [], repositories: ["o/r"], references: [], decisions: [], risks: [], openQuestions: [], evidence: [],
  tickets: [ticket("a"), ticket("b")],
};

async function world() {
  const paths = await tempPaths();
  const clock = new FakeClock();
  const deps: ContextDeps = { env: {}, paths, run: fakeRunner(() => undefined).run, clock };
  const store = new DraftStore({ stateDir: paths.stateDir, clock });
  const dir = join(paths.stateDir, "drafts");
  const file = (id: string, name: string) => join(dir, id, name);
  let issue = 0;
  const published = async () => {
    const { draft: { id }, revision: { hash } } = await store.create(CONTENT, { author: OWNER, summary: MARKER });
    await store.toReview(id, { by: OWNER, hash });
    const approval = { revision: 1, hash, at: new Date(clock.now()).toISOString(), signature: { credentialId: "c", nonce: "n", assertion: {} } };
    await store.approve(id, { approval, seen: { state: "in-review", approvals: 0, returns: 0 } });
    await store.beginPublishing(id, { hash, target: { tracker: "github", owner: "olive", repository: "o/r" } });
    for (const { name: step } of publishSteps(CONTENT)) {
      const opens = opensIssue(stepKind(step));
      await store.startStep(id, { step, ...(opens ? { bodyHash: sha("body") } : {}) });
      issue += opens ? 1 : 0;
      await store.finishStep(id, { step, ...(opens ? { issue: { key: `o/r#${issue}`, url: `https://github.com/o/r/issues/${issue}` } } : {}) });
    }
    await store.publish(id);
    return id;
  };
  const edit = async (id: string, text: string, name = "a") => {
    clock.advance(1_000);
    await store.recordSection(id, { ticket: name, hash: sha(text), approved: { kind: "owner-edit", editedAt: EDITED } });
  };
  const open = async () => (await store.openEdits()).edits.map(({ draft, number }) => [draft, number]);
  /** A new instance each time, as after a restart of the inbox server. */
  const needs = async () => {
    const now = await createWebViews(deps, { store: { list: async () => [] } } as unknown as Inbox).now();
    expect(nowSchema.safeParse(now).error).toBeUndefined();
    expect(JSON.stringify(now)).not.toContain(MARKER);
    return now.needsYou;
  };
  const items = async () => (await needs()).filter(({ id }) => id?.startsWith("section-edit:"));
  const klyro = async (argv: readonly string[], env: Record<string, string> = {}) => {
    const said = { out: "", err: "", failed: false, error: undefined as string | undefined };
    const program = buildProgram({ ...deps, env, out: (t: string) => void (said.out += t), err: (t: string) => void (said.err += t), fail: () => void (said.failed = true), atTerminal: () => true } as never);
    await program.exitOverride().parseAsync(["draft", ...argv], { from: "user" }).catch((e: unknown) => void (said.error = (e as Error).message));
    expect(JSON.stringify(said)).not.toContain(MARKER);
    return said;
  };
  const activity = async () => (await new ActivityLog({ stateDir: paths.stateDir, clock }).read(20)).map(({ action, subject, ok }) => [action, subject, ok]);
  return { paths, clock, deps, store, dir, file, published, edit, open, needs, items, klyro, activity };
}

/** Posts to the settle route as the localhost page does. */
async function settle(w: Awaited<ReturnType<typeof world>>, id: string, body: unknown) {
  const page = { origin: "http://localhost:6767", onHost: () => true, peer: () => undefined, kind: "local-browser", passkey: async () => undefined, recovery: "" };
  const logged: string[] = [];
  const handling = { page, port: 6767, clock: w.clock, drafts: draftsService(w.deps), signInConfig: { signInOn: async () => false }, activity: activityLog(w.deps), log: (line: string) => void logged.push(line) } as unknown as Handling;
  const path = `/drafts/${id}/changes/settle`;
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: "POST", url: path, headers: { origin: page.origin, "content-type": "application/json", "x-klyro": "1" } });
  let [status, said] = [0, ""];
  const res = { writeHead: (code: number) => ((status = code), res), end: (chunk?: unknown) => void (said += String(chunk ?? "")) };
  await dispatch(req as unknown as IncomingMessage, res as unknown as ServerResponse, new URL(`${API_PREFIX}${path}`, page.origin), localhostHandlers(handling), "local", recordingOf(handling, page as never));
  expect(said + logged.join("")).not.toContain(MARKER);
  return { status, body: JSON.parse(said) as Record<string, unknown> };
}

describe("the item of an edit", () => {
  it("asks about every edit up to the time, names the ticket by its ref and offers Settle, for a ticket on no board", async () => {
    const w = await world();
    const id = await w.published();
    expect(await w.items()).toEqual([]);
    await w.edit(id, "one");
    const at = new Date(w.clock.now()).toISOString();
    const [item, ...others] = await w.items();
    expect(others).toEqual([]);
    expect(item).toEqual({
      kind: "ticket",
      id: `section-edit:${id}:1`,
      label: "Section edit",
      title: "Did you make the changes to the approved section of o/r#2?",
      text: expect.stringContaining(`This may cover several edits, up to ${UNTIL}.`),
      ticket: "o/r#2",
      since: at,
      link: URL_A,
      actions: [{ id: "settle-section-edit", label: "Settle", issue: "o/r#2", draft: id, number: 1 }],
      related: [{ kind: "ticket", label: "o/r#2", href: URL_A }],
    });
    for (const words of ["If one was not yours, or GitHub no longer has its text", "stop the ticket's worker if one runs, put the approved text back, and settle this then."]) expect(item?.text).toContain(words);
  });

  it("holds no title of the ticket that a board knows", async () => {
    const w = await world();
    await w.edit(await w.published(), "one");
    const track: TrackEntry = { ref: parseTicketRef("o/r#1"), addedAt: EDITED, switches: { ...DEFAULT_SWITCHES, paused: true }, gateSources: {} as TrackEntry["gateSources"] };
    const views = new WebViews({
      registry: { list: async () => [track] },
      tracks: async () => ({ read: async () => ({ entry: track, fresh: true, track: { ref: track.ref, title: "The track", url: "https://github.com/o/r/issues/1", tickets: [{ ref: parseTicketRef("o/r#2"), title: MARKER, status: "ready", labels: [], blockedBy: [], url: URL_A, state: "open" }] } }) }) as never,
      sessions: async () => ({ list: async () => [] }) as never,
      store: { list: async () => [] },
      settled: async () => false,
      events: { read: async () => [], cursor: async () => 0 },
      doctor: async () => [],
      config: async () => configSchema.parse({}),
      settings: { recent: async () => [] },
      clock: w.clock,
      sectionEdits: () => w.store.openEdits(),
    });
    const now = await views.now();
    expect(JSON.stringify(now.tracks)).toContain(MARKER);
    const item = now.needsYou.find(({ id }) => id?.startsWith("section-edit:"));
    expect(item?.ticket).toBe("o/r#2");
    expect(JSON.stringify(item)).not.toContain(MARKER);
  });

  it("names the draft of an edit whose ticket has no usable key, and keeps the other edits", async () => {
    const w = await world();
    const edit = { draft: "dr-0a1b2c3d", number: 1, key: "o/r#2", hash: sha("one"), at: EDITED, editedAt: EDITED };
    const views = new WebViews({
      registry: { list: async () => [] },
      tracks: async () => ({}) as never,
      sessions: async () => ({ list: async () => [] }) as never,
      store: { list: async () => [] },
      settled: async () => false,
      events: { read: async () => [], cursor: async () => 0 },
      doctor: async () => [],
      config: async () => configSchema.parse({}),
      settings: { recent: async () => [] },
      clock: w.clock,
      sectionEdits: async () => ({ edits: [{ ...edit, draft: "dr-00000001", key: MARKER }, edit], problems: [] }),
    });
    const { needsYou } = await views.now();
    expect(needsYou.map(({ id }) => id)).toEqual(["section-edit:dr-0a1b2c3d:1", "draft:dr-00000001"]);
    expect(JSON.stringify(needsYou)).not.toContain(MARKER);
  });

  it("gives one per entry; a settled one stays away after a restart, and a later edit gives a new one", async () => {
    const w = await world();
    const id = await w.published();
    await w.edit(id, "one");
    await w.edit(id, "two");
    expect((await w.items()).map((n) => n.id)).toEqual([`section-edit:${id}:1`, `section-edit:${id}:2`]);
    expect((await w.store.settleEdit(id, 1)).settled).toBe(true);
    expect((await w.items()).map((n) => n.id)).toEqual([`section-edit:${id}:2`]);
    await w.store.settleEdit(id, 2);
    expect(await w.items()).toEqual([]);
    await w.edit(id, "three", "b");
    expect((await w.items()).map((n) => [n.id, n.ticket])).toEqual([[`section-edit:${id}:3`, "o/r#3"]]);
    expect((await stat(w.file(id, "section-notices.json"))).mode & 0o777).toBe(0o600);
  });

  it("gives none for a section approved with a signed decision, and keeps the numbers of the edits around it", async () => {
    const w = await world();
    const id = await w.published();
    await w.store.recordSection(id, { ticket: "a", hash: sha("signed"), approved: { kind: "signed-decision", decision: "approve-section-x", answeredAt: EDITED } });
    expect(await w.items()).toEqual([]);
    expect((await w.klyro(["changes"])).out).toContain("No edit of an approved section waits for you.");
    await w.edit(id, "two");
    expect((await w.items()).map((n) => n.id)).toEqual([`section-edit:${id}:2`]);
    await expect(w.store.settleEdit(id, 1)).rejects.toThrow("no edit of an approved section with that number");
    expect((await w.store.settleEdit(id, 2)).settled).toBe(true);
  });

  it("shows a new entry 2 after an older sections.json was put back, though the first entry 2 is settled", async () => {
    const w = await world();
    const id = await w.published();
    await w.edit(id, "one");
    const older = await readFile(w.file(id, "sections.json"), "utf8");
    await w.edit(id, "two");
    await w.store.settleEdit(id, 2);
    expect(await w.open()).toEqual([[id, 1]]);
    await writeFile(w.file(id, "sections.json"), older);
    // The same text again: only its time differs.
    await w.edit(id, "two");
    expect(await w.open()).toEqual([[id, 1], [id, 2]]);
  });
});

describe("files that cannot be read", () => {
  it.each<[string, (w: Awaited<ReturnType<typeof world>>, id: string) => Promise<unknown>]>([
    ["a broken draft.json", (w, id) => writeFile(w.file(id, "draft.json"), `{"${MARKER}`)],
    ["a missing draft.json", (w, id) => rm(w.file(id, "draft.json"))],
    ["a broken sections.json", (w, id) => writeFile(w.file(id, "sections.json"), `{"${MARKER}`)],
    ["a sections.json of a ticket never published", async (w, id) => writeFile(w.file(id, "sections.json"), (await readFile(w.file(id, "sections.json"), "utf8")).replace('"a"', '"gone"'))],
  ])("give one health item for %s, with no path, and keep the other drafts' items", async (_what, damage) => {
    const w = await world();
    const [bad, good] = [await w.published(), await w.published()];
    await w.edit(bad, "one");
    await w.edit(good, "one");
    await damage(w, bad);
    const needs = await w.needs();
    expect(needs.filter(({ id }) => id?.startsWith("section-edit:")).map(({ id }) => id)).toEqual([`section-edit:${good}:1`]);
    const health = needs.filter(({ id }) => id?.startsWith("draft"));
    expect(health).toEqual([expect.objectContaining({ kind: "health", id: `draft:${bad}`, title: `Klyro cannot read draft ${bad}` })]);
    expect(JSON.stringify(health)).not.toContain(w.paths.stateDir);
    const { out, err, failed } = await w.klyro(["changes"]);
    expect([out.includes(`${good} 1: o/r#5`), err.includes(`The edits of draft ${bad} cannot be read: `), failed]).toEqual([true, true, true]);
  });

  it("show every edit again for a broken section-notices.json, and the next settling writes it new", async () => {
    const w = await world();
    const id = await w.published();
    await w.edit(id, "one");
    await w.edit(id, "two");
    await w.store.settleEdit(id, 1);
    for (const text of [`{"${MARKER}`, JSON.stringify({ version: 2 }), (await readFile(w.file(id, "section-notices.json"), "utf8")).replace(id, "dr-00000000")]) {
      await writeFile(w.file(id, "section-notices.json"), text);
      expect((await w.items()).map((n) => n.id)).toEqual([`section-edit:${id}:1`, `section-edit:${id}:2`]);
    }
    await w.store.settleEdit(id, 2);
    expect(await w.open()).toEqual([[id, 1]]);
  });

  it("give one health item for the whole folder, with no path", async () => {
    const w = await world();
    await w.edit(await w.published(), "one");
    await chmod(w.dir, 0o000);
    try {
      const items = (await w.needs()).filter(({ id }) => id?.startsWith("draft"));
      expect(items).toEqual([expect.objectContaining({ kind: "health", id: "drafts:folder" })]);
      expect(JSON.stringify(items)).not.toContain(w.paths.stateDir);
    } finally {
      await chmod(w.dir, 0o700);
    }
  });
});

describe("POST /drafts/{id}/changes/settle", () => {
  it("settles one, answers with its command, and writes nothing the second time", async () => {
    const w = await world();
    const id = await w.published();
    await w.edit(id, "one");
    await w.edit(id, "two");
    expect(await settle(w, id, { number: 2 })).toEqual({ status: 200, body: { command: `klyro draft settle ${id} 2`, text: `Settled change 2 of draft ${id}: the edits of o/r#2 up to ${UNTIL}.` } });
    expect(await w.open()).toEqual([[id, 1]]);
    const before = await stat(w.file(id, "section-notices.json"));
    expect(await settle(w, id, { number: 2 })).toMatchObject({ status: 200, body: { text: expect.stringContaining("was settled before") } });
    expect((await stat(w.file(id, "section-notices.json"))).ino).toBe(before.ino);
    expect(await w.activity()).toContainEqual(["postDraftChangeSettle", `${id} 2`, true]);
  });

  it("answers 404 for an unknown draft or no id, 409 for a number without an edit and 400 for none, and writes nothing", async () => {
    const w = await world();
    const id = await w.published();
    await w.edit(id, "one");
    const files = async () => (await readdir(w.dir, { recursive: true })).sort();
    const before = await files();
    for (const [draft, body, status] of [["dr-00000000", { number: 1 }, 404], ["..%2Fx", { number: 1 }, 404], [id, { number: 2 }, 409], [id, { number: MAX_EDIT_NUMBER }, 409], [id, { number: MAX_EDIT_NUMBER + 1 }, 400], [id, { number: 1.5 }, 400], [id, { number: 0 }, 400], [id, { number: "1" }, 400], [id, {}, 400]] as const) {
      expect((await settle(w, draft, body)).status, JSON.stringify([draft, body])).toBe(status);
    }
    expect(await files()).toEqual(before);
  });
});

describe("klyro draft changes and settle", () => {
  it("list each open edit, and settle one", async () => {
    const w = await world();
    const id = await w.published();
    expect((await w.klyro(["changes"])).out).toBe("No edit of an approved section waits for you.\n");
    await w.edit(id, "one");
    const at = new Date(w.clock.now()).toISOString().slice(0, 19).replace("T", " ");
    expect((await w.klyro(["changes"])).out.split("\n")[0]).toBe(`${id} 1: o/r#2, may cover several edits up to ${UNTIL}, recorded ${at} UTC, ${URL_A}`);
    expect((await w.klyro(["settle", id, "1"])).out).toBe(`Settled change 1 of draft ${id}: the edits of o/r#2 up to ${UNTIL}.\n`);
    expect((await w.klyro(["settle", id, "1"])).out).toBe(`Change 1 of draft ${id} was settled before; nothing was written.\n`);
    expect((await w.klyro(["changes"])).out).toBe("No edit of an approved section waits for you.\n");
    expect((await w.activity())[0]).toEqual(["draft settle", `${id} 1`, true]);
  });

  it("refuse what is no number and no such edit", async () => {
    const w = await world();
    const id = await w.published();
    expect((await w.klyro(["settle", id, String(MAX_EDIT_NUMBER)])).error).toContain("no edit of an approved section with that number");
    for (const number of [String(MAX_EDIT_NUMBER + 1), "0", "x", "1.5", "1e3", " 1"]) expect((await w.klyro(["settle", id, number])).error).toMatch(/^use `klyro draft settle/);
    expect((await w.klyro(["settle", id, "1"])).error).toContain("no edit of an approved section with that number");
    expect((await w.klyro(["settle", "../x", "1"])).error).toContain("not a draft id");
  });

  it("refuse in a session of any role, before they read a file", async () => {
    const w = await world();
    const id = await w.published();
    await w.edit(id, "one");
    await writeFile(w.file(id, "draft.json"), "{");
    for (const env of [{ KLYRO_ROLE: "manager" }, { KLYRO_ROLE: "" }, { KLYRO_SESSION: "" }]) {
      for (const argv of [["changes"], ["settle", id, "1"], ["settle", id, "x"]]) expect(await w.klyro(argv, env as unknown as Record<string, string>)).toEqual({ out: "", err: "", failed: false, error: DRAFT_OWNER_ONLY });
    }
  });
});
