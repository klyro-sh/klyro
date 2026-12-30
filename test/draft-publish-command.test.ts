/** `klyro draft publish`: what it asks, prints and starts (klyro-sh/klyro#704). Only fakes of the trackers, the code host and tmux: no real GitHub or Linear. */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityLog } from "../src/activity-log.js";
import { buildProgram, type ProgramDeps } from "../src/cli.js";
import { createTrackService, draftsService } from "../src/context.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import type { DraftAuthor, DraftContent, DraftTicket } from "../src/drafts/model.js";
import { publishSteps } from "../src/drafts/publish-steps.js";
import { DraftsService } from "../src/drafts/service.js";
import { DraftStore } from "../src/drafts/store.js";
import type { Runner } from "../src/exec.js";
import { DRAFT_OWNER_ONLY } from "../src/owner-only.js";
import { formatTicketRef, parseTicketRef, type TicketRef } from "../src/refs.js";
import { SessionService } from "../src/sessions/service.js";
import { safeText } from "../src/text.js";
import type { Trackers } from "../src/tracker/registry.js";
import { TicketWriteUnconfirmedError } from "../src/tracker/tracker.js";
import { linearWorld, mapping } from "./fake-linear.js";
import { FakeTerminal } from "./fake-terminal.js";
import { FakeTracker } from "./fake-tracker.js";
import { FakeClock, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

/** The trackers the context makes, and how often it did. */
const fake = vi.hoisted(() => ({ trackers: undefined as unknown, made: 0 }));
vi.mock("../src/tracker/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/tracker/registry.js")>()),
  createTrackers: () => {
    fake.made += 1;
    return fake.trackers as Trackers;
  },
}));
beforeEach(() => {
  fake.made = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
});

const ORIGIN = "http://localhost:6767";
const OWNER: DraftAuthor = { kind: "owner" };
const MARK = "| ";
const CTRL_C = "\u0003";
const PUBLISH = "Publish these issues? [y/N] ";
const MANAGER = "Start its manager? [y/N] ";
const MANAGER_LINE = "Start its manager with: klyro session start manager o/app#1";
const UNKNOWN_READERS = "Klyro could not find out who can read it";
const PUBLIC_READERS = "public: everybody can read it";
const HOLDS = "the approach, the risks and the names of the repositories only read";

const ticket = (id: string, repository: string, dependsOn: string[] = [], change: Partial<DraftTicket> = {}): DraftTicket => ({
  id, repository, title: `Title of ${id}`, problem: "SECRET-TEXT is lost.", outcome: "It is kept.", acceptance: ["`npm test` passes."], outOfScope: ["A search."], covers: ["keep"], dependsOn, ...change,
});
/** Tickets in two repositories, a dependency and a repository that is only read. */
const content = (change: Partial<DraftContent> = {}): DraftContent => ({
  title: "Keep answers", objective: "Answers survive a restart.", background: "", approach: "A file.",
  requirements: [{ id: "keep", text: "Answers are kept." }], nonGoals: [], assumptions: [], repositories: ["o/app", "o/lib"], references: ["o/read"],
  decisions: [], risks: [], openQuestions: [], evidence: [], tickets: [ticket("web", "o/lib", ["store"]), ticket("store", "o/app")], ...change,
});
const STEPS = ["parent", "ticket store", "child store", "ticket web", "child web", "blocked web by store", "register", "event"];

class TestTracker extends FakeTracker {
  /** Runs before an issue is opened, with its body. */
  opening: ((body: string) => void | Promise<void>) | undefined;
  linking: (() => Promise<void>) | undefined;
  override async createTrack(repo: { owner: string; repo: string }, title: string, body: string) {
    await this.opening?.(body);
    return super.createTrack(repo, title, body);
  }
  override async createUnlinked(repo: { owner: string; repo: string }, title: string, body: string) {
    await this.opening?.(body);
    return super.createUnlinked(repo, title, body);
  }
  override async linkTicket(track: TicketRef, sub: TicketRef) {
    await this.linking?.();
    return super.linkTicket(track, sub);
  }
  all() {
    return [...this.tickets.values()];
  }
}

type Visibility = "public" | "private" | "down";
interface Input {
  /** What the owner types at each question, in order; without it there is no terminal. */
  readonly typed?: readonly string[];
  readonly env?: Record<string, string>;
  /** Runs while the first question waits. */
  readonly meanwhile?: () => Promise<unknown>;
}

async function world() {
  const paths = await tempPaths();
  for (const dir of [paths.configDir, paths.stateDir]) await mkdir(dir, { recursive: true });
  await writeFile(paths.configFile, "{}");
  const clock = new FakeClock();
  const tracker = new TestTracker();
  fake.trackers = { github: tracker };
  /** What the code host says of each repository, and every question to it. */
  const host: { visibility: Record<string, Visibility>; asked: string[] } = { visibility: { "o/app": "private", "o/lib": "private" }, asked: [] };
  const run: Runner = async (program, args, options = {}) => {
    if (program === "gitleaks") return { code: 0, stdout: JSON.stringify([{ RuleID: "github-pat", File: "", StartLine: (options.input ?? "").split("\n").length }]), stderr: "" };
    const repo = /repos\/([^/\s]+\/[^/\s]+)/.exec(args.join(" "))?.[1];
    if (program !== "gh" || repo === undefined) return { code: 127, stdout: "", stderr: "" };
    host.asked.push(repo);
    const visibility = host.visibility[repo.toLowerCase()] ?? "down";
    return visibility === "down" ? { code: 1, stdout: "", stderr: "HTTP 502" } : { code: 0, stdout: `true\n${visibility}\n`, stderr: "" };
  };
  const deps: ProgramDeps = { env: { GITHUB_TOKEN: "t" }, paths, run, clock, out: () => {}, fail: () => {}, interactive: async () => 0 };
  const store = new DraftStore({ stateDir: paths.stateDir, clock });
  const service = draftsService(deps);
  const passkeyFile = join(paths.stateDir, "passkey.json");
  const signer = new Signer({ passkeys: new PasskeyStore(passkeyFile), clock, origin: ORIGIN });
  const mac = new SoftAuthenticator(ORIGIN);
  await signer.register(mac.register(await signer.registrationOptions()) as never);
  const drafted = async (value = content()) => (await store.create(value, { author: OWNER, summary: "first" })).draft.id;
  const toReview = async (id: string) => void (await store.toReview(id, { by: OWNER, hash: (await store.revision(id)).hash }));
  const sign = async (id: string) => {
    const { options, content: over } = await service.approvalOptions(id, (await store.revision(id)).hash, signer);
    await service.approve(over, mac.sign(options as { challenge: string }) as never, signer);
  };
  const approved = async (value = content()) => {
    const id = await drafted(value);
    await toReview(id);
    await sign(id);
    return id;
  };
  /** A newer revision, approved with the signature that needs. */
  const reapprove = async (id: string, value: DraftContent) => {
    await store.revise(id, { base: (await store.get(id)).revisions.length, content: value, author: OWNER, summary: "a change" });
    await toReview(id);
    await sign(id);
  };
  const file = (id: string) => join(paths.stateDir, "drafts", id, "draft.json");
  const files = async () => {
    const entries = (await readdir(paths.stateDir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
    return Promise.all(entries.map(async (path) => [path, await readFile(path, "utf8")]));
  };
  /** Runs `klyro draft publish` as bin.ts does. */
  const publish = async (id: string, flags: readonly string[] = [], input: Input = {}) => {
    const result = { out: "", err: "", code: 0, questions: 0 };
    const terminalInput = () => {
      if (input.typed === undefined) return undefined;
      const terminal = new FakeTerminal();
      const typed = input.typed[result.questions] ?? "";
      const first = result.questions === 0;
      result.questions += 1;
      void (async () => {
        if (first) await input.meanwhile?.();
        terminal.write(typed);
      })();
      return terminal;
    };
    const program = buildProgram({
      ...deps, env: input.env ?? deps.env, terminalInput, atTerminal: () => true,
      out: (text) => void (result.out += text), err: (text) => void (result.err += text), fail: () => void (result.code = 1),
    });
    try {
      await program.exitOverride().parseAsync(["node", "klyro", "draft", "publish", id, ...flags]);
    } catch (error) {
      result.err += `klyro: ${safeText((error as Error).message)}\n`;
      result.code = 1;
    }
    expect(result.out + result.err).not.toContain("\\u000a");
    return { ...result, lines: result.out.split("\n").slice(0, -1), errors: result.err.split("\n").slice(0, -1) };
  };
  const log = async () => (await new ActivityLog({ stateDir: paths.stateDir, clock }).read(100)).map(({ action, subject, ok }) => ({ action, subject, ok }));
  return { paths, clock, tracker, host, deps, store, service, passkeyFile, drafted, toReview, approved, reapprove, file, files, publish, log, opened: () => tracker.all().map(({ ref }) => formatTicketRef(ref)) };
}
type World = Awaited<ReturnType<typeof world>>;

const line = (id: string, ok: boolean) => ({ action: "draft publish", subject: id, ok });
const managers = (work: () => Promise<unknown> = async () => ({ record: { name: "klyro-manager-x", cwd: "/state/managers/x" } })) =>
  vi.spyOn(SessionService.prototype, "startManager").mockImplementation(work as never);
const marked = (lines: readonly string[]) => lines.filter((l) => l.startsWith(MARK)).map((l) => l.slice(MARK.length));
/** Refused or stopped before anything was sent. */
async function expectNothingSent(w: World, id: string, before: Buffer) {
  expect(w.opened()).toEqual([]);
  expect((await readFile(w.file(id))).equals(before)).toBe(true);
}
/** A run that the tracker refused at the ticket `web`, the first issue of o/lib. */
async function stopped(w: World, flags: readonly string[] = []) {
  const id = await w.approved();
  w.tracker.opening = (body) => {
    if (body.includes("ticket web -->")) throw Object.assign(new Error(body), { name: "HttpError", status: 422 });
  };
  const result = await w.publish(id, flags);
  w.tracker.opening = undefined;
  return { id, result };
}

describe("a run", () => {
  it("prints each step once, in order, then the track, which reads like any other", async () => {
    const w = await world();
    const id = await w.approved();
    const { lines, err, code } = await w.publish(id);
    const url = (key: string) => w.tracker.all().find(({ ref }) => formatTicketRef(ref) === key) && `https://github.com/${key.replace("#", "/issues/")}`;
    const issue: Record<string, string> = { parent: "o/app#1", "ticket store": "o/app#2", "ticket web": "o/lib#1" };
    expect(lines).toEqual([
      "The issues go to:", "| o/app", "private", "| o/lib", "private",
      ...STEPS.map((name, i) => `Step ${i + 1} of 8, ${name}${issue[name] === undefined ? "" : `: ${issue[name]} ${url(issue[name])}`}`),
      `Draft ${id} is published as the track o/app#1 ${url("o/app#1")}`,
      MANAGER_LINE,
    ]);
    expect([err, code]).toEqual(["", 0]);
    const { track: { tickets } } = await (await createTrackService(w.deps)).read(parseTicketRef("o/app#1"));
    expect(tickets.map((t) => [formatTicketRef(t.ref), t.status, t.blockedBy.map(({ ref }) => formatTicketRef(ref))])).toEqual([["o/app#2", "new", []], ["o/lib#1", "new", ["o/app#2"]]]);
    expect(await w.log()).toEqual([line(id, true)]);
  });

  it("asks nothing about private repositories", async () => {
    const w = await world();
    const { err, code } = await w.publish(await w.approved(), [], { typed: ["n\r"] });
    expect(err).not.toContain(PUBLISH);
    expect(code).toBe(0);
  });

  it.each([["public", "public", PUBLIC_READERS], ["unknown", "down", UNKNOWN_READERS]] as const)("asks about a repository that is %s, and names exactly that one", async (_, visibility, said) => {
    for (const yes of ["y\r", "yes\r"]) {
      const w = await world();
      w.host.visibility["o/lib"] = visibility;
      const { err, errors, code } = await w.publish(await w.approved(), [], { typed: [yes, "n\r"] });
      expect(errors.slice(1, 3)).toEqual(["| o/lib", said]);
      expect(marked(errors)).toEqual(["o/lib"]);
      expect(err).toContain(PUBLISH);
      // The parent goes to the private one.
      expect(err).not.toContain(HOLDS);
      expect([code, w.opened().length]).toEqual([0, 3]);
    }
  });

  it.each([["n", "n\r"], ["an empty answer", "\r"], ["Ctrl-C", CTRL_C]])("sends nothing on %s", async (_, typed) => {
    const w = await world();
    w.host.visibility["o/lib"] = "public";
    const id = await w.approved();
    const before = await readFile(w.file(id));
    const { err, code } = await w.publish(id, [], { typed: [typed] });
    expect(err).toContain("klyro: Nothing was sent.");
    expect(code).toBe(1);
    await expectNothingSent(w, id, before);
    expect(await w.log()).toEqual([]);
  });

  it("refuses without a terminal and names --yes, with which it publishes and says the same", async () => {
    const w = await world();
    Object.assign(w.host.visibility, { "o/app": "down", "o/lib": "public" });
    const id = await w.approved();
    const before = await readFile(w.file(id));
    const refused = await w.publish(id);
    expect(refused.code).toBe(1);
    expect(refused.errors.at(-1)).toContain("--yes");
    await expectNothingSent(w, id, before);
    expect(await w.log()).toEqual([]);
    const { errors, code, questions } = await w.publish(id, ["--yes"], { typed: ["n\r"] });
    expect(errors).toEqual(refused.errors.slice(0, -1));
    expect(errors.slice(1, 5)).toEqual(["| o/app", UNKNOWN_READERS, "| o/lib", PUBLIC_READERS]);
    expect([code, questions]).toEqual([0, 0]);
  });

  it("says what the parent issue holds when others can read it, and --parent-repo puts it elsewhere", async () => {
    const w = await world();
    w.host.visibility["o/app"] = "public";
    const id = await w.approved();
    const { err, code } = await w.publish(id, [], { typed: ["n\r"] });
    expect(err).toContain(HOLDS);
    expect(err).toContain("--parent-repo");
    expect(code).toBe(1);
    const moved = await w.publish(id, ["--parent-repo", "o/lib"], { typed: ["y\r", "n\r"] });
    expect(moved.err).not.toContain(HOLDS);
    expect(moved.out).toContain("as the track o/lib#1 ");
  });

  it("publishes no revision approved while the question waits", async () => {
    const w = await world();
    Object.assign(w.host.visibility, { "o/lib": "down", "o/open": "public" });
    const id = await w.approved();
    let before = Buffer.alloc(0);
    const meanwhile = async () => {
      await w.reapprove(id, content({ repositories: ["o/open"], tickets: [ticket("store", "o/open")] }));
      before = await readFile(w.file(id));
    };
    const { errors, code } = await w.publish(id, [], { typed: ["y\r"], meanwhile });
    expect(errors.at(-1)).toBe(`the approved revision of draft ${id} changed, so nothing was sent; run the command again`);
    expect(code).toBe(1);
    await expectNothingSent(w, id, before);
    expect(await w.log()).toEqual([line(id, false)]);
  });

  it("refuses a draft approved right after it was read as not approved, or changed before the code host was asked", async () => {
    const real = DraftsService.prototype.view;
    for (const start of ["inReview", "approved"] as const) {
      const w = await world();
      const id = start === "approved" ? await w.approved() : await w.drafted();
      if (start === "inReview") await w.toReview(id);
      vi.spyOn(DraftsService.prototype, "view").mockImplementationOnce(async function (this: DraftsService, ...args) {
        const view = await real.apply(this, args);
        await w.reapprove(id, content({ title: "Newer" }));
        return view;
      });
      const { code, err } = await w.publish(id, ["--yes"]);
      expect(code, start).toBe(1);
      expect(err, start).toContain(start === "approved" ? "changed while Klyro read it" : "in the state in-review");
      expect(w.opened(), start).toEqual([]);
    }
  });

  it("names each repository once, in the order of its first issue", async () => {
    const w = await world();
    const id = await w.approved(content({ tickets: [ticket("first", "o/lib"), ticket("second", "O/App", ["first"])] }));
    const { lines } = await w.publish(id);
    expect(lines.slice(0, 5)).toEqual(["The issues go to:", "| o/app", "private", "| o/lib", "private"]);
  });

  it("names the team on Linear, asks nothing, and asks the code host nothing", async () => {
    const w = await world();
    const linear = await linearWorld();
    fake.trackers = { github: w.tracker, linear: linear.tracker };
    await writeFile(w.paths.configFile, JSON.stringify({ providers: { tracker: "linear", linear: mapping } }));
    const id = await w.approved(content({ repositories: ["Zed/App"], tickets: [ticket("store", "Zed/App")] }));
    const { lines, err, code } = await w.publish(id);
    expect(lines[0]).toBe("The issues go to the team APP of your tracker.");
    expect([err, code, w.host.asked, linear.issues.size]).toEqual(["", 0, [], 2]);
    expect(lines.at(-1)).toMatch(/^Start its manager with: klyro session start manager linear:example:zed\/app:APP-\d+$/i);
  });
});

describe("what it refuses before a run", () => {
  it.each(["draft", "in-review", "does not count", "abandoned"] as const)("%s: with its reason, no question and no call", async (state) => {
    const w = await world();
    w.host.visibility["o/app"] = "public";
    const id = state === "does not count" ? await w.approved() : await w.drafted();
    if (state === "does not count") await rm(w.passkeyFile);
    if (state === "in-review") await w.toReview(id);
    if (state === "abandoned") await w.store.abandon(id, { by: OWNER });
    const { err, out, code, questions } = await w.publish(id, [], { typed: ["y\r"] });
    expect(err).toContain(state === "does not count" ? "the approval does not verify" : state);
    expect([out, code, questions, w.host.asked, fake.made]).toEqual(["", 1, 0, [], 0]);
    // The run itself refuses an abandoned one.
    expect(await w.log()).toEqual(state === "abandoned" ? [line(id, false)] : []);
  });

  it("every session, before it reads a file", async () => {
    const w = await world();
    const reads = [vi.spyOn(DraftsService.prototype, "view"), vi.spyOn(DraftsService.prototype, "publishPlan")];
    const id = await w.approved();
    reads.forEach((spy) => spy.mockClear());
    for (const env of [{ KLYRO_ROLE: "manager" }, { KLYRO_ROLE: "" }, { KLYRO_SESSION: "klyro-x" }, { KLYRO_SESSION: "" }] as Array<Record<string, string>>) {
      for (const flags of [[], ["--dry-run"], ["--yes"]]) expect((await w.publish(id, flags, { env })).err).toBe(`klyro: ${DRAFT_OWNER_ONLY}\n`);
    }
    for (const spy of reads) expect(spy).not.toHaveBeenCalled();
  });
});

describe("a run that stopped", () => {
  it("prints the way to go on with the options given, which finishes, and asks again while a public issue is to open", async () => {
    const w = await world();
    w.host.visibility["o/lib"] = "public";
    const { id, result } = await stopped(w, ["--parent-repo", "o/app", "--yes"]);
    expect(result.code).toBe(1);
    expect(result.errors.at(-2)).toContain(`publishing draft ${id} stopped at step 4 of 8, "ticket web"`);
    expect(result.errors.at(-1)).toBe(`Go on with: klyro draft publish ${id} --parent-repo o/app --yes`);
    expect(result.out + result.err).not.toContain("SECRET-TEXT");
    const no = await w.publish(id, [], { typed: ["n\r"] });
    expect(no.err).toContain(PUBLISH);
    expect(no.code).toBe(1);
    const { lines, code } = await w.publish(id, ["--parent-repo", "o/app", "--yes"]);
    expect(code).toBe(0);
    expect(lines[0]).toMatch(/^Step 4 of 8, ticket web: o\/lib#1 /);
    expect(w.opened()).toEqual(["o/app#1", "o/app#2", "o/lib#1"]);
    expect(await w.log()).toEqual([line(id, true), line(id, false)]);
  });

  it("asks nothing once every issue is open", async () => {
    const w = await world();
    w.host.visibility["o/lib"] = "public";
    const id = await w.approved();
    let links = 0;
    w.tracker.linking = async () => {
      if (++links === 2) throw new Error("down");
    };
    const first = await w.publish(id, ["--yes"]);
    expect(first.errors.at(-1)).toBe(`Go on with: klyro draft publish ${id} --yes`);
    w.host.asked = [];
    const { lines, err, code } = await w.publish(id);
    expect(lines[0]).toBe("Every issue is open already.");
    expect([err, code, w.host.asked]).toEqual(["", 0, []]);
  });

  it("prints no such command once the draft was abandoned", async () => {
    const w = await world();
    const id = await w.approved();
    w.tracker.linking = async () => void (await w.store.abandon(id, { by: OWNER }));
    const { err, code } = await w.publish(id);
    expect(err).toContain("the draft was abandoned");
    expect(err).not.toContain("Go on with");
    expect(code).toBe(1);
  });

  it("prints two problems on two lines", async () => {
    const w = await world();
    const long = "\u200b".repeat(60);
    const id = await w.approved(content({ title: long, tickets: [ticket("store", "o/app", [], { title: long })] }));
    const { errors, code } = await w.publish(id);
    expect(errors).toHaveLength(3);
    expect(errors[1]).toMatch(/^title: /);
    expect(errors[2]).toMatch(/^tickets\[0\]\.title: /);
    expect(code).toBe(1);
    expect(await w.log()).toEqual([line(id, false)]);
  });

  it("leaves a failed line for an error that is no refusal too", async () => {
    const w = await world();
    const id = await w.approved();
    vi.spyOn(DraftsService.prototype, "publish").mockRejectedValueOnce(new Error("not signed in"));
    const { err, code } = await w.publish(id);
    expect([err, code]).toEqual(["klyro: not signed in\n", 1]);
    expect(await w.log()).toEqual([line(id, false)]);
  });
});

describe("the track's manager", () => {
  it.each(["y\r", "yes\r"])("is started once on %j, with what klyro session start manager prints", async (typed) => {
    const w = await world();
    const start = managers();
    const id = await w.approved();
    const { lines, err, code } = await w.publish(id, [], { typed: [typed] });
    expect(err).toContain(MANAGER);
    expect(start.mock.calls.map(([ref]) => formatTicketRef(ref))).toEqual(["o/app#1"]);
    const told = [
      "Started klyro-manager-x in /state/managers/x.",
      "Watch it with `klyro session attach klyro-manager-x`; detach with Ctrl-b d.",
      "The first session in a repo stops at Claude Code's folder-trust prompt until you answer it there; `klyro session list` shows needs-trust.",
    ];
    expect(lines.slice(-3)).toEqual(told);
    expect([code, (await w.store.get(id)).state]).toEqual([0, "published"]);
    let out = "";
    await buildProgram({ ...w.deps, out: (text) => void (out += text) }).parseAsync(["node", "klyro", "session", "start", "manager", "o/app#1"]);
    expect(out).toBe(`${told.join("\n")}\n`);
  });

  it.each<[string, readonly string[], readonly string[] | undefined]>([
    ["no", [], ["n\r"]], ["an empty answer", [], ["\r"]], ["Ctrl-C", [], [CTRL_C]], ["no terminal", [], undefined], ["--yes with a waiting y", ["--yes"], ["y\r"]],
  ])("is not started on %s", async (_, flags, typed) => {
    const w = await world();
    const start = managers();
    const id = await w.approved();
    const { lines, code } = await w.publish(id, flags, typed === undefined ? {} : { typed });
    expect(start).not.toHaveBeenCalled();
    expect(lines.at(-1)).toBe(MANAGER_LINE);
    expect([code, (await w.store.get(id)).state]).toEqual([0, "published"]);
    expect(await w.log()).toEqual([line(id, true)]);
  });

  it("that fails to start: says that the track is published, why, and how to start it", async () => {
    const w = await world();
    managers(() => Promise.reject(new Error("no tmux\u001b[2J")));
    const id = await w.approved();
    const { lines, errors, code } = await w.publish(id, [], { typed: ["y\r"] });
    expect(errors.at(-1)).toBe("The track o/app#1 is published, but its manager did not start: no tmux\\u001b[2J");
    expect(lines.at(-1)).toBe(MANAGER_LINE);
    expect([code, (await w.store.get(id)).state]).toEqual([1, "published"]);
    expect(await w.log()).toEqual([line(id, false)]);
  });

  it("is only named for a draft that is published already, with no question, tracker or line in the log", async () => {
    const w = await world();
    const start = managers();
    const id = await w.approved();
    await w.publish(id);
    fake.made = 0;
    const { lines, err, code, questions } = await w.publish(id, [], { typed: ["y\r"] });
    expect(lines).toEqual([`Draft ${id} is published already, as the track o/app#1 https://github.com/o/app/issues/1`, MANAGER_LINE]);
    expect([err, code, questions, fake.made, start.mock.calls.length]).toEqual(["", 0, 0, 0, 0]);
    expect(await w.log()).toEqual([line(id, true)]);
  });
});

describe("--dry-run", () => {
  /** The same run, which asks nothing, calls no tracker and changes no file. */
  const dry = async (w: World, id: string, flags: readonly string[] = []) => {
    const before = await w.files();
    const made = fake.made;
    const result = await w.publish(id, ["--dry-run", ...flags], { typed: ["y\r"] });
    expect(await w.files()).toEqual(before);
    expect([fake.made - made, result.questions]).toEqual([0, 0]);
    return result;
  };
  /** The marked pieces under the `n`th line `heading`, up to the next line without the mark. */
  const under = (lines: readonly string[], heading: string, n = 0): string[] => {
    const at = lines.flatMap((l, i) => (l.startsWith(heading) ? [i] : []))[n] ?? -1;
    expect(at, heading).toBeGreaterThan(-1);
    const rest = lines.slice(at + 1);
    return marked(rest.slice(0, rest.findIndex((l) => !l.startsWith(MARK))));
  };
  const headings = (lines: readonly string[]) => lines.filter((_, i) => i > 0 && lines[i - 1] === "").slice(0, -1);

  it("reads the draft's plan once", async () => {
    const w = await world();
    const id = await w.approved();
    const reads = vi.spyOn(DraftStore.prototype, "revision");
    expect((await w.publish(id, ["--dry-run"])).code).toBe(0);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("prints its parts in order, and who can read each repository", async () => {
    const w = await world();
    Object.assign(w.host.visibility, { "o/app": "public", "o/open": "down" });
    const value = content({ repositories: ["o/app", "o/lib", "o/open"], tickets: [ticket("web", "o/lib", ["store"]), ticket("store", "O/App"), ticket("third", "o/open")] });
    const id = await w.approved(value);
    const { lines, code } = await dry(w, id);
    expect(code).toBe(0);
    expect(lines.slice(0, 2)).toEqual([`Draft ${id}, revision 1, hash ${(await w.store.revision(id)).hash}`, "State: approved"]);
    const links = 'Links ("child": under the parent; "blocked": waits for the other)';
    expect(headings(lines)).toEqual(["Where the issues go", ...["parent", "ticket store", "ticket web", "ticket third"].map((s) => `Issue of the step "${s}"`), links, "Steps left"]);
    expect(lines.slice(3, 11)).toEqual(["Where the issues go", "The issues go to:", "| o/app", PUBLIC_READERS, "| o/lib", "private", "| o/open", UNKNOWN_READERS]);
    expect(lines.slice(lines.indexOf(links) + 1, lines.indexOf("Steps left") - 1)).toEqual(["child store", "child web", "child third", "blocked web by store"]);
    expect(lines.slice(lines.indexOf("Steps left") + 1, -3)).toEqual(publishSteps(value).map(({ name }) => name));
    expect(lines.at(-2)).toBe("0 titles and 0 bodies over the limit.");
  });

  it("works in each state, and looks up no repository before a review or after an abandon", async () => {
    const w = await world();
    const id = await w.drafted();
    const unasked = "Klyro did not look who can read it";
    const states: ReadonlyArray<readonly [string, () => Promise<unknown>, boolean]> = [
      ["draft", async () => {}, false], ["in-review", () => w.toReview(id), true], ["abandoned", () => w.store.abandon(id, { by: OWNER }), false],
    ];
    for (const [state, move, looks] of states) {
      await move();
      w.host.asked = [];
      const { out, code } = await dry(w, id);
      expect([code, out.includes(`State: ${state}\n`), out.includes(unasked), w.host.asked.length > 0], state).toEqual([0, true, !looks, looks]);
    }
    const published = await w.approved();
    await w.publish(published);
    const logged = await w.log();
    const { lines } = await dry(w, published);
    expect(lines).toContain("Every issue is open already.");
    expect(lines.slice(lines.indexOf("Steps left") + 1, lines.indexOf("Steps left") + 2)).toEqual(["None"]);
    expect(lines).toContain('Issue of the step "ticket web", done: o/lib#1 https://github.com/o/lib/issues/1');
    expect(await w.log()).toEqual(logged);
  });

  it("prints exactly the text that a run then sends", async () => {
    const w = await world();
    const text = `${"a😀漢".repeat(60)}\n\n${"long ".repeat(40)}\u200b\u{e0041}\nlast`;
    const id = await w.approved(content({ title: "漢😀".repeat(50), objective: text, tickets: [ticket("store", "o/app", [], { problem: text })] }));
    const { lines } = await dry(w, id);
    await w.publish(id);
    const sent = w.tracker.all();
    expect(sent).toHaveLength(2);
    for (const [i, { title, body }] of sent.entries()) {
      expect(under(lines, "Title", i).join("")).toBe(title);
      const pieces = under(lines, "Body", i);
      expect(pieces.join("")).toBe(body.replaceAll("\n", ""));
      // Each line of the text starts a marked line of its own.
      let at = 0;
      for (const one of body.split("\n")) {
        let joined = pieces[at++] ?? "missing";
        while (joined.length < one.length) joined += pieces[at++] ?? "missing";
        expect(joined).toBe(one);
      }
      expect(at).toBe(pieces.length);
    }
    for (const l of lines) expect([...l].reduce((sum, c) => sum + (/^[ -~]$/.test(c) ? 1 : 2), 0), l).toBeLessThanOrEqual(l.startsWith("Draft") ? 120 : 100);
    for (const l of lines.filter((one) => one.startsWith(MARK))) expect([...l].reduce((sum, c) => sum + (/^[ -~]$/.test(c) ? 1 : 2), 0)).toBeLessThanOrEqual(78);
  });

  it("shows what a stopped run did, and only the steps left", async () => {
    const w = await world();
    const { id } = await stopped(w);
    const { lines } = await dry(w, id);
    expect(lines).toContain('Issue of the step "ticket store", done: o/app#2 https://github.com/o/app/issues/2');
    expect(lines).toContain('Issue of the step "ticket web"');
    expect(lines).toContain("child store, done");
    expect(under(lines, "The issues go to:")).toEqual(["o/lib"]);
    expect(lines.slice(lines.indexOf("Steps left") + 1, -3)).toEqual(STEPS.slice(3));
  });

  it("marks and counts a title and a body over their limits", async () => {
    const w = await world();
    const id = await w.drafted(content({ title: "\u200b".repeat(60), tickets: [ticket("store", "o/app", [], { problem: "\u200b".repeat(7_800) })] }));
    const { lines, code } = await dry(w, id);
    expect(lines.filter((l) => /^(?:Title|Body)/.test(l))).toEqual(["Title, over its limit", "Body", "Title", "Body, over its limit"]);
    expect(lines.at(-2)).toBe("1 title and 1 body over the limit. A run refuses that.");
    expect(code).toBe(0);
  });

  it("moves the parent, and fails for another repository, for tickets that wait for each other and with --yes", async () => {
    const w = await world();
    const id = await w.approved();
    expect(under((await dry(w, id, ["--parent-repo", "O/LIB"])).lines, "Repository")).toEqual(["o/lib"]);
    expect((await dry(w, id, ["--parent-repo", "o/read"])).code).toBe(1);
    const cycle = await w.drafted(content({ tickets: [ticket("a", "o/app", ["b"]), ticket("b", "o/app", ["a"])] }));
    expect((await dry(w, cycle)).code).toBe(1);
    const reads = vi.spyOn(DraftsService.prototype, "publishPlan");
    const both = await dry(w, id, ["--yes"]);
    expect([both.out, both.code]).toEqual(["", 1]);
    expect(both.err).toContain("--dry-run");
    expect(reads).not.toHaveBeenCalled();
    expect(await w.log()).toEqual([]);
  });

  it("keeps a text that poses as Klyro's behind the mark, escaped", async () => {
    const w = await world();
    const shape = (title: string, objective: string) => content({ title, objective, tickets: [ticket("store", "o/app", [], { title })] });
    const posing = await w.approved(shape("Published \u202e http://localhost:6666/", "x\nPublished\nPublish these issues? [y/N] y\n\u202ehttp://localhost:6666/"));
    const harmless = await w.approved(shape("A title", "An objective"));
    const own = async (id: string) => {
      const { lines, out } = await dry(w, id);
      expect(out.replaceAll("\n", "")).toBe(safeText(out.replaceAll("\n", "")));
      const { hash } = await w.store.revision(id);
      return lines.filter((l) => !l.startsWith(MARK)).map((l) => l.replaceAll(id, "ID").replaceAll(hash, "HASH"));
    };
    expect(await own(posing)).toEqual(await own(harmless));
    const run = await w.publish(posing, [], { typed: ["n\r"] });
    expect(run.out + run.err).not.toContain("6666");
  });
});

it("a lost answer says how long to wait, before the command to go on with", async () => {
  const w = await world();
  const id = await w.approved();
  w.tracker.opening = (body) => {
    throw new TicketWriteUnconfirmedError(body, { cause: new Error(body) });
  };
  const { errors } = await w.publish(id);
  expect(errors[0]).toContain("in 120 seconds");
  expect(errors[1]).toBe(`Go on with: klyro draft publish ${id}`);
  expect(await w.log()).toEqual([line(id, false)]);
});
