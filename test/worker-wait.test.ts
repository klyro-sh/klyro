import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { type Runner, runProcess } from "../src/exec.js";
import { readActivity, recordActivity } from "../src/sessions/activity.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { safeGitEnv } from "../src/sessions/safe-git.js";
import { COMPACT_DONE_LINE, deleteWait, readWait, recordWait, WAIT_LOCK_MS, waitFile, waitLock } from "../src/sessions/wait.js";
import { DecisionStore } from "../src/decisions/store.js";
import { emptyState } from "../src/pipeline/state.js";
import { parseTicketRef } from "../src/refs.js";
import { SessionService } from "../src/sessions/service.js";
import { FakeGitHub } from "./fake-github.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";
import { EMPTY_SCREEN, TYPED_SCREEN } from "./fixtures/claude-code/screens-2.1.346.js";

const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);
const SEC = 1000;
const MIN = 60_000;
const S = "klyro-worker-o-r-2";
const WORKER_ENV = { KLYRO_SESSION: S, KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2", GITHUB_TOKEN: "test-token" };

/** One clone with a linked worktree, made by real git, shared by the suite. */
let repo: { repoDir: string; wt: string; head: string };

let repoRoot = "";

beforeAll(async () => {
  // Not tempDir: that one is removed after each test, and this clone serves the whole suite.
  repoRoot = await realpath(await mkdtemp(join(tmpdir(), "klyro-wait-")));
  const root = repoRoot;
  const repoDir = join(root, "state", "repos", "o", "r");
  const wt = join(root, "state", "worktrees", "o", "r", "2");
  const env = { ...safeGitEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = async (dir: string, ...args: string[]) => {
    const result = await runProcess("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { env });
    expect(result.code, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  await mkdir(repoDir, { recursive: true });
  await git(repoDir, "init", "-q");
  await writeFile(join(repoDir, "a.txt"), "one\n");
  await git(repoDir, "add", ".");
  await git(repoDir, "commit", "-qm", "one");
  await git(repoDir, "worktree", "add", "-q", "-b", "klyro/2", wt);
  repo = { repoDir, wt, head: await git(wt, "rev-parse", "HEAD") };
});

afterAll(async () => {
  if (repoRoot !== "") await rm(repoRoot, { recursive: true, force: true });
});

/**
 * The CLI with a tmux that shows `screen` and notes what is typed into it,
 * real git with no owner config, and a fake detached start.
 */
async function cli(options: { env?: Record<string, string>; role?: "worker" | "manager" | "none"; screen?: string; worktree?: { repoDir: string; path: string } } = {}) {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC" }));
  const role = options.role ?? "worker";
  if (role !== "none") {
    const worktree = options.worktree ?? { repoDir: repo.repoDir, path: repo.wt };
    await new SessionRegistry(join(paths.stateDir, "sessions.json")).put({
      name: S,
      role,
      ref: role === "worker" ? "o/r#2" : "o/r#1",
      cwd: worktree.path,
      startedAt: new Date(T0 - 60 * MIN).toISOString(),
      ...(role === "worker" ? { worktree: { ...worktree, branch: "klyro/2" }, track: "o/r#1" } : {}),
    });
  }
  const screen = { value: options.screen ?? EMPTY_SCREEN };
  const alive = { value: true };
  const sent: string[] = [];
  const gitCalls: string[][] = [];
  const run: Runner = async (program, args, runOptions) => {
    if (program === "tmux") {
      if (args.includes("list-panes")) return { code: 0, stdout: alive.value ? `${S}|0||${(T0 - 60 * MIN) / SEC}\n` : "", stderr: "" };
      if (args.includes("capture-pane")) return { code: 0, stdout: screen.value, stderr: "" };
      if (args.includes("set-buffer")) sent.push(args.at(-1) ?? "");
      return { code: 0, stdout: "", stderr: "" };
    }
    if (program === "git") {
      gitCalls.push([...args]);
      return runProcess(program, args, { ...runOptions, env: { ...runOptions?.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const clock = new FakeClock(T0);
  const gh = new FakeGitHub();
  /** Set to answer GitHub's calls another way. */
  const network: { fetch?: typeof fetch } = {};
  const detached: string[][] = [];
  let out = "";
  const exec = async (args: string[], stdin: object | string = "", env: Record<string, string> = options.env ?? WORKER_ENV) => {
    out = "";
    const program = buildProgram({
      env,
      paths,
      clock,
      run,
      detach: async (argv) => {
        detached.push([...argv]);
      },
      out: (text) => {
        out += text;
      },
      fail: () => {},
      interactive: async () => 0,
      github: { fetch: (...args) => (network.fetch ?? gh.fetch)(...args), throttle: false },
      stdin: async () => (typeof stdin === "string" ? stdin : JSON.stringify(stdin)),
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", ...args]);
    return out;
  };
  const wait = () => readWait(paths.stateDir, S);
  const hook = (name: string, input: object = {}) => exec(["hook", name], { transcript_path: "/p/t.jsonl", ...input });
  return { exec, hook, wait, paths, clock, sent, detached, screen, alive, gitCalls, gh, network, dir: paths.stateDir };
}

type Cli = Awaited<ReturnType<typeof cli>>;

const stoppedWait = async (k: Cli, on: "ci" | "review" | "compact", extra: object = {}) => {
  await recordWait(k.dir, S, { on, at: k.clock.now(), ...(on !== "compact" ? { head: repo.head } : {}) });
  await k.hook("stop");
  const wait = await k.wait();
  expect(wait?.stoppedAt).toBe(k.clock.now());
  if (Object.keys(extra).length > 0) await writeFile(waitFile(k.dir, S), JSON.stringify({ ...wait, ...extra }));
};

describe("klyro worker waiting", () => {
  it("records a ci wait with the worktree's head, and says to end the turn", async () => {
    const k = await cli();
    const out = await k.exec(["worker", "waiting", "ci"]);
    expect(out).toBe("Recorded: you wait on ci. End your turn now; Klyro tells you when to carry on.\n");
    expect(await k.wait()).toEqual({ version: 1, on: "ci", at: T0, head: repo.head });
    expect(JSON.parse(await readFile(join(k.dir, "sessions", S, "wait.json"), "utf8"))).toMatchObject({ on: "ci", at: T0, head: repo.head });
    // Klyro's checked git: it names the clone's folder and the worktree.
    expect(k.gitCalls.some((a) => a.some((x) => x.startsWith("--git-dir=")) && a.includes("rev-parse"))).toBe(true);
  });

  it("records review with a head and compact without one", async () => {
    const k = await cli();
    expect(await k.exec(["worker", "waiting", "review"])).toContain("Recorded: you wait on review.");
    expect(await k.wait()).toMatchObject({ on: "review", head: repo.head });
    expect(await k.exec(["worker", "waiting", "compact"])).toContain("Recorded: you wait on compact.");
    expect(await k.wait()).toEqual({ version: 1, on: "compact", at: T0 });
  });

  it("runs only inside a worker session with a worker record, and then writes or reads no wait", async () => {
    const refused = /runs only inside a Klyro worker session/;
    const cases: Array<[Parameters<typeof cli>[0], Record<string, string>]> = [
      [{}, { ...WORKER_ENV, KLYRO_ROLE: "manager" }],
      [{}, { KLYRO_ROLE: "worker", KLYRO_REF: "o/r#2" }],
      [{ role: "none" }, WORKER_ENV],
      [{ role: "manager" }, WORKER_ENV],
    ];
    for (const [options, env] of cases) {
      const k = await cli(options);
      // A broken wait.json would read as no wait; it must stay untouched.
      await mkdir(join(k.dir, "sessions", S), { recursive: true });
      await writeFile(waitFile(k.dir, S), "untouched");
      await expect(k.exec(["worker", "waiting", "ci"], "", env)).rejects.toThrow(refused);
      expect(await readFile(waitFile(k.dir, S), "utf8")).toBe("untouched");
      expect(k.gitCalls).toEqual([]);
    }
  });

  it("refuses a wait that is not ci, review, compact, ticket or decision", async () => {
    const k = await cli();
    await expect(k.exec(["worker", "waiting", "soon"])).rejects.toThrow(/ci, review, compact, ticket or decision/);
    expect(await k.wait()).toBeUndefined();
  });

  it("refuses when the worktree's HEAD cannot be read, and writes nothing", async () => {
    const k = await cli({ worktree: { repoDir: repo.repoDir, path: join(await tempDir(), "elsewhere") } });
    await expect(k.exec(["worker", "waiting", "ci"])).rejects.toThrow(/could not read your worktree's HEAD/);
    await expect(readFile(waitFile(k.dir, S), "utf8")).rejects.toThrow(/ENOENT/);
  });

  describe("on another ticket", () => {
    /** The clerk's record of `tickets`; GitHub has the same, but for those `now` names, which o/r#1, the one track here, holds too. */
    const tracked = async (tickets: Record<string, string>, now: Record<string, string> = {}) => {
      const k = await cli();
      await new TrackRegistry(join(k.paths.configDir, "tracks.json")).add(parseTicketRef("o/r#1"), new Date(T0));
      const onGitHub = { ...tickets, ...now };
      for (const [ref, status] of Object.entries(onGitHub)) k.gh.addIssue(ref, { labels: [`klyro:${status}`], state: status === "done" ? "CLOSED" : "OPEN" });
      k.gh.addIssue("o/r#1", { labels: ["klyro:track"], subIssues: Object.keys(onGitHub) });
      await mkdir(k.dir, { recursive: true });
      const entries = Object.entries(tickets).map(([ref, status]) => [ref, { track: "o/r#1", status, closed: status === "done", ciPending: false }]);
      await writeFile(join(k.dir, "clerk.json"), JSON.stringify({ ...emptyState(), tickets: Object.fromEntries(entries) }));
      return k;
    };
    const OTHER = SessionService.nameFor("worker", parseTicketRef("o/r#3"));

    it("records the ticket, reading no git", async () => {
      const k = await tracked({ "o/r#2": "working", "o/r#3": "review" });
      expect(await k.exec(["worker", "waiting", "ticket", "O/R#3"])).toContain("Recorded: you wait on O/R#3.");
      expect(await k.wait()).toEqual({ version: 1, on: "ticket", at: T0, ticket: "O/R#3" });
      expect(k.gitCalls).toEqual([]);
    });

    it("refuses a ticket whose end would never wake the worker", async () => {
      const k = await tracked({ "o/r#2": "working", "o/r#3": "working", "o/r#4": "done", "o/r#5": "ready", "o/r#6": "working" });
      const refuses = (args: string[], why: RegExp) => expect(k.exec(["worker", "waiting", ...args])).rejects.toThrow(why);
      await refuses(["ticket"], /name the ticket/);
      await refuses(["ci", "o/r#3"], /only .* takes a ticket/);
      await refuses(["ticket", "o/r#2"], /your own ticket/);
      k.gh.addIssue("o/r#9", { labels: ["klyro:working"] });
      await refuses(["ticket", "o/r#9"], /not a ticket of any track/);
      await refuses(["ticket", "o/r#4"], /already done or closed/);
      await refuses(["ticket", "o/r#5"], /is ready: no one works on it yet/);
      // o/r#6 waits on o/r#3, which waits on this worker's o/r#2.
      for (const [session, ticket] of [[OTHER, "o/r#2"], [SessionService.nameFor("worker", parseTicketRef("o/r#6")), "o/r#3"]] as const) {
        await mkdir(join(k.dir, "sessions", session), { recursive: true });
        await recordWait(k.dir, session, { on: "ticket", at: T0, ticket });
      }
      await refuses(["ticket", "o/r#6"], /waits on your ticket/);
      expect(await k.wait()).toBeUndefined();
    });

    it("records a ticket the runner claimed, or the manager added, after the clerk last ran", async () => {
      for (const stale of [{ "o/r#3": "new" }, { "o/r#3": "ready" }, {}]) {
        const k = await tracked({ "o/r#2": "working", ...stale }, { "o/r#3": "working" });
        expect(await k.exec(["worker", "waiting", "ticket", "o/r#3"])).toContain("Recorded: you wait on o/r#3.");
        expect(await k.wait()).toEqual({ version: 1, on: "ticket", at: T0, ticket: "o/r#3" });
      }
    });

    it("asks GitHub nothing about a ticket the clerk has under way, and once about another", async () => {
      const k = await tracked({ "o/r#2": "working", "o/r#3": "held" }, { "o/r#4": "review" });
      await k.exec(["worker", "waiting", "ticket", "o/r#3"]);
      expect(k.gh.requests).toEqual([]);
      await k.exec(["worker", "waiting", "ticket", "o/r#4"]);
      expect(k.gh.requests).toMatchObject([{ method: "POST", path: "/graphql" }]);
    });

    it("refuses a working ticket on no track that runs here, and one that cannot be read, and records nothing", async () => {
      const k = await tracked({ "o/r#2": "working" });
      k.gh.addIssue("o/r#8", { labels: ["klyro:working"] });
      k.gh.addIssue("o/r#50", { labels: ["klyro:track"], subIssues: ["o/r#7"] });
      k.gh.addIssue("o/r#7", { labels: ["klyro:working"] });
      for (const ref of ["o/r#8", "o/r#7"]) await expect(k.exec(["worker", "waiting", "ticket", ref])).rejects.toThrow(/not a ticket of any track/);
      await expect(k.exec(["worker", "waiting", "ticket", "o/r#99"])).rejects.toThrow(/could not be read now \(it was not found\); nothing was recorded/);
      expect(await k.wait()).toBeUndefined();
    });

    it("says why the ticket could not be read in its own words, never the tracker's", async () => {
      const k = await tracked({ "o/r#2": "working" });
      const refusal = async (answer: typeof fetch) => {
        k.network.fetch = answer;
        return k.exec(["worker", "waiting", "ticket", "o/r#4"]).then(() => "", (e: Error) => e.message);
      };
      const down = await refusal(async () => new Response(JSON.stringify({ message: "secret detail" }), { status: 401, headers: { "content-type": "application/json" } }));
      expect(down).toMatch(/could not be read now \(the tracker answered HTTP 401\); nothing was recorded/);
      const odd = await refusal(async () => new Response(JSON.stringify({ data: { repository: { issue: { secret: "detail" } } } }), { status: 200, headers: { "content-type": "application/json" } }));
      expect(odd).toMatch(/^Klyro failed on o\/r#4 with an unexpected \w+; nothing was recorded\. Log it with/);
      expect(down + odd).not.toMatch(/secret|detail/);
      expect(await k.wait()).toBeUndefined();
    });

    it("sees the wait another worker is recording at the same moment", async () => {
      const k = await tracked({ "o/r#2": "working", "o/r#3": "working" });
      const lock = join(k.dir, "ticket-waits.lock");
      await writeFile(lock, `${process.pid}\n`);
      await mkdir(join(k.dir, "sessions", OTHER), { recursive: true });
      // The other worker holds the lock: it writes its wait and lets go while this one waits.
      k.clock.sleep = async () => {
        await recordWait(k.dir, OTHER, { on: "ticket", at: T0, ticket: "o/r#2" });
        await rm(lock);
      };
      await expect(k.exec(["worker", "waiting", "ticket", "o/r#3"])).rejects.toThrow(/waits on your ticket/);
      expect(await k.wait()).toBeUndefined();
    });
  });

  describe("on an owner decision", () => {
    const decided = async () => {
      const k = await cli();
      const store = new DecisionStore({ dir: join(k.dir, "decisions"), clock: k.clock });
      const post = (id: string, track = "o/r#1") => store.post(sampleDecision({ id, track }));
      return { ...k, store, post };
    };

    it("records an open decision of its track by id alone, and the stop hook covers the turn end once", async () => {
      const k = await decided();
      await k.post("d-1");
      expect(await k.exec(["worker", "waiting", "decision", "d-1"])).toBe("Recorded: you wait on decision d-1. End your turn now; Klyro tells you when to carry on.\n");
      expect(await k.wait()).toEqual({ version: 1, on: "decision", at: T0, decision: "d-1" });
      expect(k.gitCalls).toEqual([]);
      await k.hook("stop");
      expect((await k.wait())?.stoppedAt).toBe(T0);
      await k.hook("stop");
      expect(await k.wait()).toBeUndefined();
    });

    it("ends with a typed prompt, such as the manager's message", async () => {
      const k = await decided();
      await k.post("d-1");
      await k.exec(["worker", "waiting", "decision", "d-1"]);
      await k.hook("stop");
      await k.hook("prompt", { prompt: "The owner said yes." });
      expect(await k.wait()).toBeUndefined();
    });

    it("says of an answered request for a secret what follows, and records no wait", async () => {
      const k = await cli();
      const store = new DecisionStore({ dir: join(k.dir, "decisions"), clock: k.clock });
      const options = ["added", "decline"].map((id) => ({ id, label: id, effect: "x", example: "x" }));
      const refused = async (id: string, chosen: string, acted = false) => {
        const { decision } = await store.post(sampleDecision({ id, options, recommended: "decline", secretRequest: { secret: "openai", host: "api.example.com" } }));
        await store.answer(id, { chosen, note: "", by: "page", digest: decision.digest });
        if (acted) await store.acted(id, chosen);
        const error = await k.exec(["worker", "waiting", "decision", id]).then(() => undefined, (e: unknown) => e as Error);
        return error?.message;
      };
      expect(await refused("secret-request-1", "added")).toBe("the owner added the secret that secret-request-1 asks for. Commit and end your turn; Klyro restarts this session with the secret, or your manager tells you what follows.");
      expect(await refused("secret-request-2", "added", true)).toBe("the owner added the secret that secret-request-2 asks for; run `klyro worker secrets` to see how to use it");
      expect(await refused("secret-request-3", "decline")).toMatch(/^secret-request-3 is already answered; ask your manager/);
      expect(await k.wait()).toBeUndefined();
    });

    it("refuses another track's decision, a missing one and a broken one with the same words, and one no longer open", async () => {
      const k = await decided();
      await k.post("other", "o/r#50");
      await k.post("d-1");
      await k.store.answer("d-1", { chosen: "disk", by: "cli" });
      await k.post("d-2");
      await k.store.withdraw("d-2", "not needed");
      await writeFile(join(k.dir, "decisions", "broken.json"), "{");
      await k.post("no-track");
      const file = join(k.dir, "decisions", "no-track.json");
      await writeFile(file, (await readFile(file, "utf8")).replaceAll("o/r#1", "not a ref"));
      const refusal = async (...id: string[]) => {
        const error = await k.exec(["worker", "waiting", "decision", ...id]).then(() => undefined, (e: unknown) => e as Error);
        return error?.message;
      };
      const missing = await refusal("nothing");
      expect(missing).toMatch(/not the id of a decision of your track/);
      for (const id of ["other", "broken", "no-track", "../d-1", "D 1"]) expect(await refusal(id), id).toBe(missing);
      expect(await refusal()).toMatch(/name the decision/);
      expect(await refusal("d-1")).toMatch(/d-1 is already answered/);
      expect(await refusal("d-2")).toMatch(/d-2 is already withdrawn/);
      expect(await k.wait()).toBeUndefined();
    });
  });

  it("reads a broken wait.json as no wait", async () => {
    const k = await cli();
    await mkdir(join(k.dir, "sessions", S), { recursive: true });
    for (const text of ["{not json", JSON.stringify({ version: 1, on: "soon", at: 1 }), JSON.stringify({ version: 1, on: "ci", at: 1, head: "HEAD" }), JSON.stringify({ version: 1, on: "ticket", at: 1 })]) {
      await writeFile(waitFile(k.dir, S), text);
      expect(await k.wait()).toBeUndefined();
    }
  });
});

describe("the hooks keep a wait to its turn", () => {
  it("stop sets stoppedAt on a wait that has none", async () => {
    const k = await cli();
    await recordWait(k.dir, S, { on: "ci", at: T0, head: repo.head });
    k.clock.advance(MIN);
    await k.hook("stop");
    expect(await k.wait()).toEqual({ version: 1, on: "ci", at: T0, head: repo.head, stoppedAt: T0 + MIN });
  });

  it("stop deletes a ci wait from an earlier turn", async () => {
    const k = await cli();
    await stoppedWait(k, "ci");
    await k.hook("stop");
    expect(await k.wait()).toBeUndefined();
  });

  it("stop keeps a stopped compact wait until its line is sent", async () => {
    const k = await cli();
    await stoppedWait(k, "compact");
    k.clock.advance(MIN);
    await k.hook("stop");
    expect(await k.wait()).toMatchObject({ on: "compact", stoppedAt: T0 });
    await writeFile(waitFile(k.dir, S), JSON.stringify({ ...(await k.wait()), sentAt: T0 + MIN }));
    await k.hook("stop");
    expect(await k.wait()).toBeUndefined();
  });

  it("stop with a broken or unreadable wait.json leaves it, exits cleanly and still records the stop", async () => {
    const k = await cli();
    await mkdir(join(k.dir, "sessions", S), { recursive: true });
    await writeFile(waitFile(k.dir, S), "{broken");
    expect(await k.hook("stop")).toBe("");
    expect(await readFile(waitFile(k.dir, S), "utf8")).toBe("{broken");
    expect((await readActivity(k.dir, S))?.event).toBe("stop");

    const j = await cli();
    // A folder where the file should be: it can be neither read nor written.
    await mkdir(waitFile(j.dir, S), { recursive: true });
    await recordActivity(j.dir, S, { event: "prompt" }, T0 - MIN);
    expect(await j.hook("stop")).toBe("");
    expect((await readActivity(j.dir, S))?.event).toBe("stop");
  });

  it("a typed prompt deletes the wait", async () => {
    const k = await cli();
    await stoppedWait(k, "review");
    await k.hook("prompt", { prompt: "go on" });
    expect(await k.wait()).toBeUndefined();
  });

  it("the prompt /compact keeps a compact wait and marks it", async () => {
    const k = await cli();
    await stoppedWait(k, "compact");
    await k.hook("prompt", { prompt: "  /compact \n" });
    expect(await k.wait()).toMatchObject({ on: "compact", stoppedAt: T0, compactPrompt: true });
  });

  it("a stopped ci wait outlives a /compact turn, which then clears compactPrompt", async () => {
    const k = await cli();
    await stoppedWait(k, "ci");
    await k.hook("prompt", { prompt: "/compact" });
    expect(await k.wait()).toMatchObject({ compactPrompt: true });
    k.clock.advance(MIN);
    await k.hook("stop");
    expect(await k.wait()).toEqual({ version: 1, on: "ci", at: T0, head: repo.head, stoppedAt: T0 });
    // The next turn end is a new turn: the wait is gone.
    await k.hook("stop");
    expect(await k.wait()).toBeUndefined();
  });

  it("session-start from a compaction notes compactedAt and starts one detached resume-wait", async () => {
    const k = await cli();
    await stoppedWait(k, "compact");
    k.clock.advance(MIN);
    await k.hook("session-start", { source: "compact" });
    expect(await k.wait()).toMatchObject({ on: "compact", stoppedAt: T0, compactedAt: T0 + MIN });
    expect(k.detached).toHaveLength(1);
    expect(k.detached[0]?.slice(2)).toEqual(["session", "resume-wait", S, String(T0)]);
  });

  it("session-start starts nothing with no wait, a ci wait, another source, or in a manager", async () => {
    const none = await cli();
    await none.hook("session-start", { source: "compact" });
    const ci = await cli();
    await stoppedWait(ci, "ci");
    await ci.hook("session-start", { source: "compact" });
    expect(await ci.wait()).not.toHaveProperty("compactedAt");
    const startup = await cli();
    await stoppedWait(startup, "compact");
    await startup.hook("session-start", { source: "startup" });
    expect(await startup.wait()).not.toHaveProperty("compactedAt");
    const manager = await cli({ env: { KLYRO_SESSION: S, KLYRO_ROLE: "manager", KLYRO_REF: "o/r#1" } });
    // A manager's hooks never stop a wait: write one stopped by hand.
    await recordWait(manager.dir, S, { on: "compact", at: manager.clock.now() });
    await writeFile(waitFile(manager.dir, S), JSON.stringify({ version: 1, on: "compact", at: manager.clock.now(), stoppedAt: manager.clock.now() }));
    await manager.hook("session-start", { source: "compact" });
    expect(await manager.wait()).not.toHaveProperty("compactedAt");
    for (const k of [none, ci, startup, manager]) expect(k.detached).toEqual([]);
  });
});

describe("the wait hooks in a session that is not a worker", () => {
  it("leave a wait as it is on a turn end and on a prompt", async () => {
    const k = await cli({ env: { KLYRO_SESSION: S, KLYRO_ROLE: "manager", KLYRO_REF: "o/r#1" } });
    await recordWait(k.dir, S, { on: "compact", at: k.clock.now() });
    const before = await readFile(waitFile(k.dir, S), "utf8");
    // In a worker, the turn end sets stoppedAt, /compact sets compactPrompt, and any other prompt deletes the wait.
    await k.hook("stop");
    expect(await readFile(waitFile(k.dir, S), "utf8")).toBe(before);
    await k.hook("prompt", { prompt: "/compact" });
    expect(await readFile(waitFile(k.dir, S), "utf8")).toBe(before);
    await k.hook("prompt", { prompt: "go on" });
    expect(await readFile(waitFile(k.dir, S), "utf8")).toBe(before);
  });
});

describe("klyro session resume-wait", () => {
  /** A compact wait through its turn end and its compaction, as the hooks leave it. */
  const compacted = async (k: Cli) => {
    await stoppedWait(k, "compact");
    k.clock.advance(SEC);
    await k.hook("session-start", { source: "compact" });
    return T0;
  };
  const resume = (k: Cli, at: number | string = T0) => k.exec(["session", "resume-wait", S, String(at)], "", {});

  it("after the full hook sequence, sends the one line once; its prompt then ends the wait", async () => {
    const k = await cli();
    await recordWait(k.dir, S, { on: "compact", at: T0 });
    await k.hook("stop");
    await k.hook("prompt", { prompt: "/compact" });
    k.clock.advance(SEC);
    await k.hook("stop");
    await k.hook("session-start", { source: "compact" });
    expect(k.detached).toHaveLength(1);
    await resume(k);
    expect(k.sent).toEqual([COMPACT_DONE_LINE]);
    expect(k.clock.sleeps).toContain(5 * SEC);
    expect(await k.wait()).toMatchObject({ sentAt: expect.any(Number) });
    await k.hook("prompt", { prompt: COMPACT_DONE_LINE });
    expect(await k.wait()).toBeUndefined();
    await k.hook("session-start", { source: "compact" });
    expect(k.detached).toHaveLength(1);
  });

  it("sends the line when the compaction ran only its own hooks and wrote the transcript", async () => {
    const k = await cli();
    await recordWait(k.dir, S, { on: "compact", at: T0 });
    await k.hook("stop");
    const transcript = join(await tempDir(), "t.jsonl");
    await writeFile(transcript, `${JSON.stringify({ type: "system", timestamp: new Date(T0 + SEC).toISOString() })}\n`);
    k.clock.advance(2 * SEC);
    await k.hook("session-start", { source: "compact", transcript_path: transcript });
    await resume(k);
    expect(k.sent).toEqual([COMPACT_DONE_LINE]);
  });

  it("sends once with the wait unchanged and the session idle, and not a second time", async () => {
    const k = await cli();
    await compacted(k);
    await resume(k);
    await resume(k);
    expect(k.sent).toEqual([COMPACT_DONE_LINE]);
    expect((await k.wait())?.sentAt).toBe(T0 + SEC + 5 * SEC);
  });

  it("sends nothing once a prompt deleted the wait, or for another wait's time", async () => {
    const gone = await cli();
    await compacted(gone);
    await gone.hook("prompt", { prompt: "go on" });
    await resume(gone);
    const stale = await cli();
    await compacted(stale);
    await resume(stale, T0 - MIN);
    expect([...gone.sent, ...stale.sent]).toEqual([]);
  });

  it("sends nothing after a prompt later than the compaction", async () => {
    const k = await cli();
    await compacted(k);
    await recordActivity(k.dir, S, { event: "prompt" }, T0 + 2 * SEC);
    await resume(k);
    expect(k.sent).toEqual([]);
  });

  it("sends nothing over a typed line, and leaves sentAt unset", async () => {
    const k = await cli({ screen: TYPED_SCREEN });
    await compacted(k);
    await resume(k);
    expect(k.sent).toEqual([]);
    expect(await k.wait()).not.toHaveProperty("sentAt");
  });

  it("refuses a manager session and an <at> that is not whole milliseconds", async () => {
    const k = await cli({ role: "manager" });
    await recordWait(k.dir, S, { on: "compact", at: T0 });
    await writeFile(waitFile(k.dir, S), JSON.stringify({ version: 1, on: "compact", at: T0, stoppedAt: T0, compactedAt: T0 }));
    await expect(resume(k)).rejects.toThrow(/not a Klyro worker session/);
    const w = await cli();
    await expect(resume(w, "1.5")).rejects.toThrow(/whole milliseconds/);
    expect([...k.sent, ...w.sent]).toEqual([]);
  });

  it("clears sentAt after a refused send", async () => {
    const k = await cli();
    await compacted(k);
    // tmux no longer lists the session: the send is refused.
    k.alive.value = false;
    await resume(k);
    expect(k.sent).toEqual([]);
    expect(await k.wait()).toMatchObject({ compactedAt: T0 + SEC });
    expect(await k.wait()).not.toHaveProperty("sentAt");
  });
});

describe("klyro session send", () => {
  it("types the manager's answer to a worker with an open question, and no carry-on line", async () => {
    const k = await cli();
    await recordActivity(k.dir, S, { event: "worker-ask", message: "Which cache?" }, T0 - MIN);
    await recordWait(k.dir, S, { on: "compact", at: T0 - MIN });
    await k.exec(["session", "send", S, "Use", "disk."], "", { KLYRO_SESSION: "klyro-manager-o-r-1", KLYRO_ROLE: "manager" });
    expect(k.sent).toEqual(["Use disk."]);
  });
});

describe("wait.json.lock", () => {
  it("gives up after WAIT_LOCK_MS on the caller's clock, and the prompt hook still records the prompt", async () => {
    const k = await cli();
    await recordWait(k.dir, S, { on: "compact", at: T0 });
    // A live holder: this process.
    await writeFile(`${waitFile(k.dir, S)}.lock`, `${process.pid}\n`);
    const clock = new FakeClock(T0);
    await expect(deleteWait(k.dir, S, waitLock(clock))).rejects.toThrow(/still holds/);
    expect(clock.now() - T0).toBeGreaterThanOrEqual(WAIT_LOCK_MS);
    expect(clock.now() - T0).toBeLessThan(WAIT_LOCK_MS + SEC);
    const before = k.clock.now();
    await k.hook("prompt", { prompt: "go on" });
    expect((await readActivity(k.dir, S))?.event).toBe("prompt");
    // The hook tried the lock on the session's clock and gave up after WAIT_LOCK_MS, leaving the wait as it was.
    expect(k.clock.now() - before).toBeGreaterThanOrEqual(WAIT_LOCK_MS);
    expect(k.clock.now() - before).toBeLessThan(WAIT_LOCK_MS + SEC);
    expect((await readWait(k.dir, S))?.on).toBe("compact");
  });
});
