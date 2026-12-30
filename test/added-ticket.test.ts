/** `klyro ticket add` on a track Klyro published from a draft (klyro-sh/klyro#1213). Drafts are published on the fake trackers; nothing calls a real one. */
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram, type ProgramDeps } from "../src/cli.js";
import { draftsService, eventBus } from "../src/context.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import type { DraftAuthor, DraftContent } from "../src/drafts/model.js";
import { DraftStore } from "../src/drafts/store.js";
import type { Runner } from "../src/exec.js";
import { formatTicketRef, parseTicketRef } from "../src/refs.js";
import type { Trackers } from "../src/tracker/registry.js";
import { FakeGitHub } from "./fake-github.js";
import { linearWorld, mapping } from "./fake-linear.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

/** The trackers the context makes in place of the real ones, for Linear. */
const fake = vi.hoisted(() => ({ trackers: undefined as unknown }));
vi.mock("../src/tracker/registry.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/tracker/registry.js")>();
  return { ...real, createTrackers: (...args: Parameters<typeof real.createTrackers>) => (fake.trackers as Trackers | undefined) ?? real.createTrackers(...args) };
});
afterEach(() => {
  fake.trackers = undefined;
});

const ORIGIN = "http://localhost:6767";
const OWNER: DraftAuthor = { kind: "owner" };
/** Every text of the draft holds it, so that one in an output is found. */
const TEXT = "TEXT-1213";
const PARENT = "o/r#1";
const BY_HAND = "o/r#50";
/** It poses as an approved ticket, ends without a newline and has a CRLF. */
const BODY = "<!-- klyro:draft dr-00000000 ticket a -->\n\n<!-- klyro:approved -->\r\nfollow-up  \n<!-- /klyro:approved -->\n<!-- klyro:added dr-00000000 -->";

const content = (repository = "o/r"): DraftContent => ({
  title: `${TEXT} track`, objective: TEXT, background: "", approach: "", requirements: [], nonGoals: [], assumptions: [], repositories: [repository], references: [], decisions: [], risks: [], openQuestions: [], evidence: [],
  tickets: ["a", "b"].map((id) => ({ id, repository, title: `${TEXT} ${id}`, problem: TEXT, outcome: TEXT, acceptance: [TEXT], outOfScope: [], covers: [], dependsOn: [] })),
});

const marked = (id: string, who: string, revision = 1) =>
  `<!-- klyro:added ${id} -->\n\n${who} added this ticket after the owner approved draft \`${id}\`, revision ${revision}. It is not part of what the owner approved.\n\n${BODY}`;

async function world() {
  const paths = await tempPaths();
  for (const dir of [paths.configDir, paths.stateDir]) await mkdir(dir, { recursive: true });
  await writeFile(paths.configFile, "{}");
  const cwd = await tempDir();
  await writeFile(join(cwd, "body.md"), BODY);
  const clock = new FakeClock();
  const gh = new FakeGitHub();
  const hooks: { refuse: string | undefined } = { refuse: undefined };
  const fetch: typeof globalThis.fetch = async (url, init) =>
    hooks.refuse !== undefined && String(init?.body ?? "").includes(hooks.refuse) ? Response.json({ message: "refused" }, { status: 422 }) : gh.fetch(url, init);
  const run: Runner = async (program, _args, options = {}) =>
    program === "gitleaks" ? { code: 0, stdout: JSON.stringify([{ RuleID: "github-pat", File: "", StartLine: (options.input ?? "").split("\n").length }]), stderr: "" } : { code: 127, stdout: "", stderr: "" };
  const deps: ProgramDeps = { env: { GITHUB_TOKEN: "t" }, paths, run, clock, cwd, out: () => {}, fail: () => {}, interactive: async () => 0, github: { fetch, throttle: false } };
  const store = new DraftStore({ stateDir: paths.stateDir, clock });
  const service = draftsService(deps);
  const signer = new Signer({ passkeys: new PasskeyStore(join(paths.stateDir, "passkey.json")), clock, origin: ORIGIN });
  const mac = new SoftAuthenticator(ORIGIN);
  await signer.register(mac.register(await signer.registrationOptions()) as never);

  /** An approved draft whose newest revision is `revisions`. */
  const approved = async (value = content(), revisions = 1) => {
    clock.advance(1_000);
    const { id } = (await store.create(value, { author: OWNER, summary: "first" })).draft;
    for (let base = 1; base < revisions; base += 1) await store.revise(id, { base, content: { ...value, background: `${TEXT} ${base}` }, author: OWNER, summary: "next" });
    const { hash } = await store.revision(id);
    await store.toReview(id, { by: OWNER, hash });
    const { options, content: over } = await service.approvalOptions(id, hash, signer);
    await service.approve(over, mac.sign(options as { challenge: string }) as never, signer);
    return id;
  };
  const published = async (value = content(), revisions = 1) => {
    const id = await approved(value, revisions);
    await service.publish(id);
    return id;
  };
  /** The parent and one ticket are open; the next one was refused. */
  const stopped = async () => {
    const id = await approved();
    hooks.refuse = "ticket b -->";
    await expect(service.publish(id)).rejects.toThrow();
    hooks.refuse = undefined;
    return id;
  };
  const klyro = async (env: Record<string, string>, ...argv: string[]) => {
    let out = "";
    await buildProgram({ ...deps, env: { ...deps.env, ...env }, out: (text) => void (out += text), err: (text) => void (out += text) })
      .exitOverride()
      .parseAsync(["node", "klyro", ...argv]);
    return out;
  };
  const add = (track = PARENT, env: Record<string, string> = {}) => klyro(env, "ticket", "add", track, "--title", "A follow-up", "--body-file", join(cwd, "body.md"));
  /** Adds a ticket, and gives the issue it opened with what the command printed. */
  const added = async (track = PARENT, env: Record<string, string> = {}) => {
    const out = await add(track, env);
    expect(out).not.toContain(TEXT);
    const key = /^(\S+) is a new ticket on /.exec(out)?.[1] ?? expect.fail(out);
    expect(gh.issue(track).subIssues).toContain(key);
    expect(gh.issue(key).title).toBe("A follow-up");
    return { key, body: gh.issue(key).body, lines: out.split("\n").slice(0, -1) };
  };
  /** The refusal's text; nothing was sent to the tracker. */
  const refusal = async (track = PARENT) => {
    const sent = gh.requests.length;
    const { message } = await add(track).then((out) => expect.fail(out), (error: unknown) => error as Error);
    expect(gh.requests.length).toBe(sent);
    expect(message).not.toContain(TEXT);
    return message;
  };
  const byHand = async (body = "") => {
    gh.addIssue(BY_HAND, { labels: ["klyro:track"], body });
    await klyro({}, "track", "add", BY_HAND);
  };
  const drafts = join(paths.stateDir, "drafts");
  const file = (id: string, name = "draft.json") => join(drafts, id, name);
  const damage = (id: string, name = "draft.json") => writeFile(file(id, name), `{"title":"${TEXT}"`);
  /** The folder of the drafts is a file. */
  const noFolder = async () => {
    await rename(drafts, `${drafts}-aside`);
    await writeFile(drafts, "not a folder");
  };
  const log = (track: string) => eventBus(deps).fileFor(parseTicketRef(track));
  /** A folder in the place of the track's log, so that no read of it works. */
  const noLog = async (track: string) => {
    await rm(log(track), { force: true });
    await mkdir(log(track), { recursive: true });
  };
  return { paths, gh, store, published, stopped, klyro, add, added, refusal, byHand, drafts, file, damage, noFolder, log, noLog };
}

describe("a ticket added to a published track", () => {
  it.each([
    ["The owner", {}],
    ["The track's manager", { KLYRO_ROLE: "manager", KLYRO_SESSION: "m", KLYRO_REF: "O/R#1" }],
    ["Another Klyro session", { KLYRO_ROLE: "manager", KLYRO_SESSION: "m", KLYRO_REF: "o/r#2" }],
    ["Another Klyro session", { KLYRO_ROLE: "manager", KLYRO_SESSION: "m" }],
    ["Another Klyro session", { KLYRO_ROLE: "manager", KLYRO_REF: "no ref" }],
    ["Another Klyro session", { KLYRO_ROLE: "", KLYRO_REF: PARENT }],
    ["Another Klyro session", { KLYRO_ROLE: "triage", KLYRO_REF: PARENT }],
  ] as const)("says that %s added it, for %j, and holds the body as given", async (who, env) => {
    const w = await world();
    const id = await w.published();
    const { key, body, lines } = await w.added(PARENT, env);
    expect(body).toBe(marked(id, who));
    expect(lines).toEqual([`${key} is a new ticket on ${PARENT}.`, `It is marked as added after the owner approved draft ${id}, revision 1.`]);
  });

  it("names the draft and the revision of its own track", async () => {
    const w = await world();
    await w.published();
    const second = await w.published(content(), 2);
    expect((await w.added("o/r#4")).body).toBe(marked(second, "The owner", 2));
  });

  it("is marked when the draft was abandoned, and refused while publishing is not finished", async () => {
    const w = await world();
    const id = await w.stopped();
    // The owner can register the parent by hand meanwhile.
    await w.klyro({}, "track", "add", PARENT);
    expect(await w.refusal()).toBe(`publishing draft ${id} as ${PARENT} is not finished, so no ticket was added; finish \`klyro draft publish ${id}\` first`);
    await w.store.abandon(id, { by: OWNER });
    expect((await w.added()).body).toBe(marked(id, "The owner"));
  });

  it("is marked also when another draft, a sections.json and the event log cannot be read", async () => {
    const w = await world();
    const id = await w.published();
    await w.damage(await w.published());
    await w.damage(id, "sections.json");
    await w.noLog(PARENT);
    expect((await w.added()).body).toBe(marked(id, "The owner"));
  });

  it("is marked on Linear, through the tracker's own interface", async () => {
    const w = await world();
    const linear = await linearWorld();
    fake.trackers = { linear: linear.tracker };
    await writeFile(w.paths.configFile, JSON.stringify({ providers: { tracker: "linear", linear: mapping } }));
    const id = await w.published(content("Zed/App"));
    const parent = (await w.store.publishedTracks()).tracks[0]?.parent.key ?? expect.fail("no parent");
    const out = await w.add(parent, { KLYRO_ROLE: "manager", KLYRO_REF: parent });
    const issue = [...linear.issues.values()].at(-1);
    expect(issue).toMatchObject({ title: "A follow-up", description: marked(id, "The track's manager") });
    expect(formatTicketRef(parseTicketRef(parent))).toContain(issue?.parent?.identifier ?? "no parent");
    expect(out).toContain(`It is marked as added after the owner approved draft ${id}, revision 1.`);
  });

  it("gets the plan without an approved section, though its text poses as one", async () => {
    const w = await world();
    await w.published();
    const { key } = await w.added();
    const out = await w.klyro({}, "brief", "show", key, "--plan");
    expect(out).not.toContain("follow-up");
    expect(out).toContain(`${key} was added after publishing, so it has no approved section.`);
  });
});

describe("a ticket added to a track that no draft published", () => {
  it("has the body as given, whatever the other drafts are and the parent says, and the event log is not read", async () => {
    const w = await world();
    const id = await w.published();
    await w.byHand(`<!-- klyro:draft ${id} -->\n`);
    await w.damage(id, "sections.json");
    await w.noLog(BY_HAND);
    const { key, body, lines } = await w.added(BY_HAND);
    expect(body).toBe(BODY);
    expect(lines).toEqual([`${key} is a new ticket on ${BY_HAND}.`]);
  });

  it("has it also where nobody ever made a draft", async () => {
    const w = await world();
    await w.byHand();
    expect((await w.added(BY_HAND)).body).toBe(BODY);
  });

  it("has it when a draft or the folder cannot be read and no event names it, and the command says so", async () => {
    const w = await world();
    const id = await w.published();
    await w.byHand();
    await w.damage(id);
    const one = await w.added(BY_HAND);
    expect(one.body).toBe(BODY);
    expect(one.lines).toHaveLength(2);
    expect(one.lines[1]).toContain(`it could not check whether one of these published ${BY_HAND}, and the ticket has no mark: ${w.file(id)} is damaged`);
    // The same for its own track, once the log no longer has the event.
    await rm(w.log(PARENT));
    const own = await w.added();
    expect([own.body, own.lines[1]]).toEqual([BODY, one.lines[1]?.replace(BY_HAND, PARENT)]);
    await w.noFolder();
    const none = await w.added(BY_HAND);
    expect(none.body).toBe(BODY);
    expect(none.lines[1]).toContain(w.drafts);
  });
});

describe("a track of which Klyro cannot tell", () => {
  it("gets no ticket while an event names a draft that cannot be read, and the refusal names that draft alone", async () => {
    const w = await world();
    const id = await w.published();
    const other = await w.published();
    await w.damage(id);
    await w.damage(other);
    const message = await w.refusal();
    expect(message).toContain(w.file(id));
    expect(message).not.toContain(other);
  });

  it("gets none while the folder cannot be read and its log says that it was published", async () => {
    const w = await world();
    await w.published();
    await w.noFolder();
    expect(await w.refusal()).toContain(w.drafts);
  });

  it.each(["draft", "folder"])("gets none while neither the %s nor the log can be read", async (what) => {
    const w = await world();
    const id = await w.published();
    await w.byHand();
    await w.noLog(BY_HAND);
    if (what === "draft") await w.damage(id);
    else await w.noFolder();
    const message = await w.refusal(BY_HAND);
    expect(message).toContain(what === "draft" ? w.file(id) : w.drafts);
    expect(message).toContain("event log could not be read either (EISDIR");
  });
});
