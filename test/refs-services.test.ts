/**
 * The pipeline, events and decisions services as the CLI prints them and as
 * they leave the state folder. The golden text under
 * test/fixtures/state-204/golden/ and the files under its after/ folder were
 * made on main before those services moved to TicketRef and ChangeRef
 * (klyro-sh/klyro#204): this suite proves that move keeps every printed
 * answer, event file, cursor, clerk.json key, decision answer and mark the same.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { Inbox } from "../src/decisions/inbox.js";
import { PasskeyStore, Signer } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { Clerk } from "../src/pipeline/clerk.js";
import { overlapMark, pairKey } from "../src/pipeline/overlaps.js";
import { repoTrustQuestion } from "../src/pipeline/repo-trust.js";
import { ClerkStateStore } from "../src/pipeline/state.js";
import { worktreePathIn } from "../src/sessions/git.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { SessionService, type TmuxHost } from "../src/sessions/service.js";
import type { NamedKey, NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import { parseBrief, withBrief } from "../src/tickets/brief.js";
import { parseTicketRef } from "../src/refs.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { sampleDecision } from "./decision-fixtures.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const FIXTURE = join(import.meta.dirname, "fixtures", "state-204");
const ref = parseTicketRef;

function golden(name: string): string {
  return join(FIXTURE, "golden", name);
}

function after(name: string): string {
  return join(FIXTURE, "after", name);
}

const BRIEF = withBrief(
  "",
  parseBrief(["## Goal", "", "Change `src/a.ts`.", "", "## Acceptance", "", "- a test passes", "", "## Out of scope", "", "None.", "", "## Accepted edge cases", "", "None."].join("\n")),
);

/**
 * A copy of test/refs-model.test.ts's world. Track Zed/App#1 with tickets
 * #10 and #11; #10 is blocked by acme/Lib#5 (open) and Zed/App#11 (closed).
 * Track Zed/Other#1 has a ticket blocked by acme/-lib#3, a name GitHub gives
 * that Klyro's parser refuses, and a ready ticket whose brief is not
 * reviewed, and a ticket in review with an open PR.
 */
function github(): FakeGitHub {
  const gh = new FakeGitHub();
  gh.addIssue("Zed/App#1", { title: "App track", subIssues: ["Zed/App#10", "Zed/App#11"], labels: ["klyro:track"] });
  gh.addIssue("Zed/App#10", { title: "Ten", labels: ["klyro:ready"], body: BRIEF, blockedBy: ["acme/Lib#5", "Zed/App#11"] });
  gh.addIssue("Zed/App#11", { title: "Eleven", labels: ["klyro:done"], body: BRIEF, state: "CLOSED" });
  gh.addIssue("acme/Lib#5", { title: "Lib five" });
  gh.addPull("Zed/App#20", { state: "MERGED", closes: ["Zed/App#11"] });
  gh.addIssue("Zed/Other#1", { title: "Other track", subIssues: ["Zed/Other#2", "Zed/Other#4", "Zed/Other#5"], labels: ["klyro:track"] });
  gh.addIssue("Zed/Other#2", { title: "Two", labels: ["klyro:ready"], body: BRIEF, blockedBy: ["acme/-lib#3"] });
  gh.addIssue("Zed/Other#4", { title: "Four", labels: ["klyro:ready"], body: BRIEF });
  gh.addIssue("acme/-lib#3", { title: "Odd lib" });
  gh.addIssue("Zed/Other#5", { title: "Five", labels: ["klyro:review"], body: BRIEF });
  gh.addPull("Zed/Other#30", { closes: ["Zed/Other#5"], checks: "PENDING", headRefName: "klyro/5" });
  return gh;
}

async function setup(tracks: readonly string[]) {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(join(paths.configDir, "config.json"), JSON.stringify({ janitor: { enabled: false } }));
  const clock = new FakeClock();
  const registry = new TrackRegistry(join(paths.configDir, "tracks.json"), clock);
  for (const track of tracks) await registry.add(ref(track), new Date(clock.now()));
  const gh = github();
  const klyro = async (...argv: string[]) => {
    let output = "";
    const program = buildProgram({
      env: { GITHUB_TOKEN: "t" },
      paths,
      run: fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run,
      out: (text) => {
        output += text;
      },
      fail: () => {
        output += "(failed)\n";
      },
      interactive: async () => 0,
      github: { fetch: gh.fetch, throttle: false },
      clock,
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", ...argv]);
    return output;
  };
  return { paths, clock, registry, klyro };
}

/** Every file under `dir`, by name, with the temporary folder's path written as `<state>`. */
async function filesIn(dir: string, stateDir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const name of (await readdir(dir)).sort()) files.set(name, (await readFile(join(dir, name), "utf8")).replaceAll(stateDir, "<state>"));
  return files;
}

describe("the runner and the clerk on refs-model's world, against the state-204 goldens", () => {
  it("print, and leave events and clerk.json, as on main", async () => {
    const { paths, klyro } = await setup(["Zed/App#1", "Zed/Other#1"]);
    await expect(await klyro("runner", "--json")).toMatchFileSnapshot(golden("runner.txt"));
    await expect(await klyro("clerk", "--json")).toMatchFileSnapshot(golden("clerk.txt"));

    const events = await filesIn(join(paths.stateDir, "events"), paths.stateDir);
    expect([...events.keys()]).toEqual(EVENT_FILES);
    for (const [name, text] of events) await expect(text).toMatchFileSnapshot(after(join("events", name)));
    await expect((await readFile(join(paths.stateDir, "clerk.json"), "utf8")).replaceAll(paths.stateDir, "<state>")).toMatchFileSnapshot(after("clerk.json"));

    // A second runner sends no event twice: brief-not-reviewed is marked.
    await klyro("runner", "--json");
    expect(await filesIn(join(paths.stateDir, "events"), paths.stateDir)).toEqual(events);
  });
});

/** The files the runner and the clerk leave under events/, as on main. */
const EVENT_FILES = ["zed__app__1.jsonl", "zed__other__1.jsonl"];

describe("refs with case, Zed/App#1 registered", () => {
  it("finds the track's signature switch for a decision on zed/app#1", async () => {
    const { clock, registry } = await setup(["Zed/App#1"]);
    const dir = await tempDir();
    const store = new DecisionStore({ dir: join(dir, "decisions"), clock });
    const inbox = new Inbox({
      store,
      passkeys: new PasskeyStore(join(dir, "passkey.json")),
      registry,
      events: { append: async () => [] as never, read: async () => [] },
      blindPick: async () => ({ state: "failed", error: "not in tests" }),
      url: "http://localhost:6767/inbox",
      now: () => clock.now(),
    });
    const { decision } = await store.post(sampleDecision({ id: "merge-x", askFirst: "merge", track: "zed/app#1", ticket: "zed/app#10" }));
    expect((await inbox.viewOf(decision)).needsSignature).toBe(true);
    await registry.setSwitch(ref("Zed/App#1"), "requireSignature", "false");
    expect((await inbox.viewOf(decision)).needsSignature).toBe(false);
  });

  it("refuses approve-merge on a track that requires signatures as on main", async () => {
    const { klyro } = await setup(["Zed/App#1"]);
    await expect(klyro("ticket", "approve-merge", "zed/app#10")).rejects.toThrow(
      "Zed/App#1 requires signed merge approvals: answer the merge question on the inbox page (`klyro inbox url`)",
    );
  });

  it("covers a worker for Zed/App#10 by the standing approval saved for zed/app", async () => {
    const w = await trustWorld();
    const report = await w.clerk.run();
    expect(report.actions).toContain(`would press "Yes, I trust this folder" in ${WORKER} (standing approval ${w.id} for zed/app)`);
  });
});

describe("overlap names", () => {
  it("keeps overlapMark and pairKey for Owner/Repo.x#12 and owner/repo.x#3", () => {
    const a = parseTicketRef("Owner/Repo.x#12");
    const b = parseTicketRef("owner/repo.x#3");
    expect(overlapMark(a, b)).toBe("[overlap 30a48908c325e8c4]");
    expect(overlapMark(b, a)).toBe("[overlap 30a48908c325e8c4]");
    expect(pairKey(a, b)).toEqual(["owner/repo.x#12", "owner/repo.x#3"]);
    expect(pairKey(b, a)).toEqual(["owner/repo.x#12", "owner/repo.x#3"]);
  });
});

const WORKER = "klyro-worker-zed-app-10-abcdef";

/** A fake tmux with one screen per session. */
class FakeTmux implements TmuxHost {
  readonly sessions = new Map<string, TmuxSession>();
  readonly screens = new Map<string, string>();
  async newSession(options: NewSessionOptions): Promise<void> {
    this.sessions.set(options.name, { name: options.name, alive: true, createdAt: "" });
  }
  async list(): Promise<TmuxSession[]> {
    return [...this.sessions.values()];
  }
  async send(): Promise<void> {}
  async sendKey(): Promise<void> {}
  async sendNamedKey(_name: string, _key: NamedKey): Promise<void> {}
  async capture(name: string): Promise<string> {
    return this.screens.get(name) ?? "";
  }
  async kill(name: string): Promise<boolean> {
    return this.sessions.delete(name);
  }
  attachCommand(name: string): readonly string[] {
    return ["tmux", "attach", name];
  }
}

/**
 * Track Zed/App#1, its ticket Zed/App#10 working, the worker for it at the
 * folder-trust prompt in Klyro's worktree, and the owner's signed standing
 * approval for zed/app. The clerk runs dry.
 */
async function trustWorld() {
  const dir = await tempDir();
  const stateDir = join(dir, "state");
  await mkdir(stateDir, { recursive: true });
  const clock = new FakeClock();
  const sessions = new SessionRegistry(join(stateDir, "sessions.json"), { clock });
  const tmux = new FakeTmux();
  const svc = new SessionService({
    tmux,
    workspaces: { ensureWorktree: async () => ({ repoDir: "", path: "", branch: "" }), removeWorktree: async () => {} },
    registry: sessions,
    config: parseConfig({}),
    stateDir,
    clock,
    env: { CLAUDE_CONFIG_DIR: dir },
    home: "/home/owner",
  });
  const tracks = new TrackRegistry(join(dir, "tracks.json"));
  await tracks.add(ref("Zed/App#1"), new Date(clock.now()));
  const store = new DecisionStore({ dir: join(stateDir, "decisions"), clock });
  const passkeys = new PasskeyStore(join(dir, "passkey.json"));
  const signer = new Signer({ passkeys, clock, origin: "http://localhost:6767" });
  const key = new SoftAuthenticator();
  await signer.register(key.register(await signer.registrationOptions()) as never);
  const inbox = new Inbox({
    store,
    passkeys,
    registry: tracks,
    events: { append: async () => [] as never, read: async () => [] },
    blindPick: async () => ({ state: "failed", error: "not in tests" }),
    url: "http://localhost:6767/inbox",
    now: () => clock.now(),
  });

  // The standing approval for zed/app, signed on the page.
  const { decision } = await inbox.post(repoTrustQuestion("zed/app", "Zed/App#1", clock.now()), { clerk: true });
  const id = decision.posted.id;
  const options = await signer.answerOptions(decision, "standing", "");
  const signature = await signer.verifyAnswer(decision, "standing", "", key.sign(options) as never);
  await store.answer(id, { chosen: "standing", by: "page", signature });

  // Zed/App#10 is working, as the clerk last read it.
  const state = new ClerkStateStore(join(stateDir, "clerk.json"));
  const current = await state.read();
  current.tickets["zed/app#10"] = { track: "Zed/App#1", status: "working", closed: false, ciPending: false };
  await state.write(current, clock.now());

  // The worker for Zed/App#10 at the prompt in its own worktree.
  const folder = worktreePathIn(stateDir, parseTicketRef("Zed/App#10"));
  await mkdir(folder, { recursive: true });
  await sessions.put({
    name: WORKER,
    role: "worker",
    ref: "Zed/App#10",
    track: "Zed/App#1",
    cwd: folder,
    startedAt: new Date(clock.now() - 60_000).toISOString(),
    worktree: { repoDir: join(stateDir, "repos", "zed", "app"), path: folder, branch: "klyro/10" },
  });
  tmux.sessions.set(WORKER, { name: WORKER, alive: true, createdAt: "" });
  const prompt = await readFile(join(import.meta.dirname, "fixtures", "claude-code", "trust-prompt-2.1.346.txt"), "utf8");
  tmux.screens.set(WORKER, prompt.replace("/tmp/klyro-trust-fixture", folder));

  const clerk = new Clerk({
    budgetGuardPercent: 20,
    tracks: {
      readTrustedConversation: () => Promise.reject(new Error("not in tests")),
      read: async () => {
        throw new Error("not in tests");
      },
      readTicket: async () => {
        throw new Error("not in tests");
      },
      readBrief: async () => {
        throw new Error("not in tests");
      },
      readResult: async () => {
        throw new Error("not in tests");
      },
      setStatus: async () => {},
    },
    registry: tracks,
    sessions: {
      list: () => svc.list(),
      trustProblems: svc.trustProblems.bind(svc),
      answerTrust: svc.answerTrust.bind(svc),
      readScreen: svc.readScreen.bind(svc),
      send: svc.send.bind(svc),
      restart: svc.restart.bind(svc),
      compact: svc.compact.bind(svc),
      endUnproven: svc.endUnproven.bind(svc),
      stop: async () => ({}) as never,
    },
    events: {
      append: async () => [] as never,
      read: async () => [],
      cursor: async () => 0,
    },
    pulls: {
      linked: async () => [],
      merge: async () => {},
      closeIssue: async () => {},
      body: async () => "",
      viewer: async () => {
        throw new Error("offline");
      },
    },
    state,
    stateDir,
    clock,
    dryRun: true,
    inbox,
  });
  return { clerk, id };
}
