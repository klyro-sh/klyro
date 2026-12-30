/**
 * One ticket from brief to merge on a runtime that is not Claude Code, with no
 * model call: the real runner, session service and clerk over the fake runtime
 * (test/fake-runtime.ts), whose agents are scripts (test/fake-agents.ts).
 * It does not cover `klyro hook`, which has no adapter for the fake.
 */
import * as childProcess from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { klyroFiles, publishedSections } from "../src/context.js";
import type { Inbox } from "../src/decisions/inbox.js";
import { DraftStore } from "../src/drafts/store.js";
import { EventBus } from "../src/events/bus.js";
import { createGitHubClient } from "../src/github/client.js";
import { closeIssue } from "../src/github/issues.js";
import { fetchLinkedChanges, fetchLinkedPulls, fetchPullFiles, readPull, squashMerge } from "../src/github/pulls.js";
import { Clerk, SETTLE_MS } from "../src/pipeline/clerk.js";
import { OverlapChecker, OverlapStore } from "../src/pipeline/overlaps.js";
import { PipelineRunner } from "../src/pipeline/runner.js";
import { ClerkStateStore } from "../src/pipeline/state.js";
import { formatChangeRef, parseTicketRef } from "../src/refs.js";
import type { RuntimeCapability } from "../src/runtimes/index.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { launchRecordFile, SessionService } from "../src/sessions/service.js";
import { briefHash, parseBrief } from "../src/tickets/brief.js";
import { createReadCache, createTrackers } from "../src/tracker/registry.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { TrackService } from "../src/tracks/service.js";
import { type Command, FakeAgents, MOST_TURNS, type Script, type ToolResult } from "./fake-agents.js";
import { FakeGitHub, type FakePull } from "./fake-github.js";
import { fakeRuntime } from "./fake-runtime.js";
import { FakeClock, tempPaths } from "./helpers.js";

// Nothing here may start a process: every function of the module throws, and the tests check that none was called.
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const refuse = (name: string) =>
    vi.fn(() => {
      throw new Error(`the pipeline on the fake runtime called ${name}`);
    });
  const mocked = Object.fromEntries(Object.entries(real).map(([name, value]) => [name, typeof value === "function" ? refuse(name) : value]));
  return { ...mocked, default: mocked };
});

const networkCall = vi.fn(() => {
  throw new Error("the pipeline on the fake runtime called the network");
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", networkCall);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const TRACK = parseTicketRef("o/r#1");
const TICKET = parseTicketRef("o/r#2");
const MANAGER = SessionService.nameFor("manager", TRACK);
/** The manager of a second track, for the two sessions that answer each other. */
const OTHER_TRACK = parseTicketRef("o/r#3");
const OTHER_MANAGER = SessionService.nameFor("manager", OTHER_TRACK);
const WORKER = SessionService.nameFor("worker", TICKET);
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

const BRIEF = `## Goal

Add a flag that prints JSON.

## Acceptance

- \`x --json\` prints JSON

## Security

- Inputs: the flag, typed by the owner.
- Trust boundaries: none; the CLI runs as the owner.
- Secrets: none touched.
- Authorization: only the owner runs the CLI.
- Data at risk: none; nothing is written.
- Threats: none beyond the ones above.

## Out of scope

None.

## Accepted edge cases

None.
`;

/** The review record the manager writes for `text`; as `reviewRecord` in test/playbooks.test.ts, which is not exported. */
const reviewRecord = (text: string): string =>
  JSON.stringify({
    briefSha256: briefHash(parseBrief(text, "write"), TICKET),
    premise: [{ claim: "`x` has no --json flag", verdict: "TRUE", evidence: "src/x.ts:12 registers the flags" }],
    findings: [{ severity: "low", finding: "name the output format", disposition: "declined", reason: "the goal names it" }],
  });

const EVENTS_WAITING = "Your background watcher ended: the track has new events.";
const ANSWER = "Name the flag --json.";
const REVIEW = "A reviewer asked for changes on o/r#10: cover the empty input.";

const ASK = "klyro worker ask 'Which flag name?'";
const OPEN_PULL = "gh pr create --head klyro/2 --title 'Add the flag' --body 'Closes o/r#2'";
const PUSH = "klyro worker push";
const WAIT = "klyro events wait o/r#1";
const ack = (id: number) => `klyro events ack o/r#1 ${id}`;
const send = (session: string, text: string) => `klyro session send ${session} '${text}'`;

/** The output of a call the script needs to go through. */
function outputOf(result: ToolResult): string {
  if ("refused" in result) throw new Error(`the guard refused a call the script needs: ${result.refused}`);
  return result.output;
}

interface WorldOptions {
  /** Capabilities the fake runtime does not have. */
  readonly lacks?: readonly RuntimeCapability[];
  /** Scripts that replace the pipeline's own, by role. */
  readonly scripts?: Readonly<Record<string, Script>>;
}

/** A track o/r#1 with one new ticket o/r#2 that has no brief, and the real services over fakes. */
async function world({ lacks = [], scripts = {} }: WorldOptions = {}) {
  const gh = new FakeGitHub();
  gh.repoLabels.set("o/r", new Set(["new", "ready", "working", "review", "held", "done", "track", "ask-before-merge"].map((name) => `klyro:${name}`)));
  gh.addIssue("o/r#1", { labels: ["klyro:track"], subIssues: ["o/r#2"] });
  gh.addIssue("o/r#2", { labels: ["klyro:new"], body: "As a user I want JSON." });
  const paths = await tempPaths();
  const { stateDir, configDir } = paths;
  const root = join(stateDir, "..");
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  const briefFile = join(root, "brief.md");
  const recordFile = join(root, "review.json");
  await writeFile(briefFile, BRIEF);
  await writeFile(recordFile, reviewRecord(BRIEF));

  const clock = new FakeClock();
  const runtime = fakeRuntime({ lacks });
  const client = createGitHubClient({ outgoing: undefined, token: "t", fetch: gh.fetch, throttle: false, onWarn: () => {} });
  const registry = new TrackRegistry(klyroFiles.tracks(configDir));
  await registry.add(TRACK, new Date(clock.now()));
  await registry.setSwitch(TRACK, "autoMerge", "true");
  await registry.setSwitch(TRACK, "readyFloor", "0");
  const tracks = new TrackService({ trackers: createTrackers(client), registry, cache: createReadCache(paths.cacheDir, clock), clock });
  const bus = new EventBus({ dir: join(stateDir, "events"), clock, waitForChange: async () => {} });

  /** Runs a `klyro` command in process, in the environment of a session or, with none, of the owner. */
  const klyro = async (argv: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<string> => {
    let output = "";
    let failed = false;
    const program = buildProgram({
      env: { ...env, GITHUB_TOKEN: "t", HOME: home },
      paths,
      home,
      run: async (command) => {
        throw new Error(`a klyro command started ${command}`);
      },
      out: (text) => {
        output += text;
      },
      fail: () => {
        failed = true;
      },
      interactive: async () => 1,
      github: { fetch: gh.fetch, throttle: false },
      clock,
      stdin: async () => "",
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", ...argv]);
    if (failed) throw new Error(`klyro ${argv.join(" ")} failed: ${output}`);
    return output;
  };

  const opened: { pull?: FakePull } = {};
  /** The pull request the worker opened. */
  const pull = (): FakePull => {
    if (opened.pull === undefined) throw new Error("the worker has not opened its pull request");
    return opened.pull;
  };
  const says = (session: string, text: string): readonly [string, Command] => [
    send(session, text),
    async () => `Sent to ${(await sessions.send(session, text)).record.name}.\n`,
  ];
  const writeBrief = `klyro brief write o/r#2 --file ${briefFile} --reviewed ${recordFile} --ready`;
  /** Every line a script may run: the argv of a `klyro` command, or what stands in for the program. */
  const table: readonly (readonly [string, readonly string[] | Command])[] = [
    [writeBrief, ["brief", "write", "o/r#2", "--file", briefFile, "--reviewed", recordFile, "--ready"]],
    [ASK, ["worker", "ask", "Which flag name?"]],
    [WAIT, ["events", "wait", "o/r#1"]],
    [ack(2), ["events", "ack", "o/r#1", "2"]],
    [ack(4), ["events", "ack", "o/r#1", "4"]],
    says(WORKER, ANSWER),
    says(WORKER, REVIEW),
    says(OTHER_MANAGER, "ping"),
    says(MANAGER, "ping"),
    [
      OPEN_PULL,
      async () => {
        opened.pull = gh.addPull("o/r#10", { closes: ["o/r#2"], headRefOid: HEAD_A, files: [], reviewDecision: "REVIEW_REQUIRED", reviews: [], checks: "SUCCESS" });
        return "opened o/r#10\n";
      },
    ],
    [
      PUSH,
      async () => {
        pull().headRefOid = HEAD_B;
        return "pushed\n";
      },
    ],
  ];
  const commands = new Map(table.map(([line, run]): [string, Command] => [line, typeof run === "function" ? run : (session) => klyro(run, session.env)]));

  /** The worker's activity during the turn in which it asked, before that turn ended. */
  const whileAsking: (string | undefined)[] = [];
  const pipelineScripts: Record<string, Script> = {
    manager: async (prompt, turn) => {
      if (prompt.startsWith("You are the Klyro manager for the track o/r#1.")) {
        outputOf(await turn.shell(writeBrief));
        return;
      }
      if (prompt !== EVENTS_WAITING) throw new Error(`the manager does not know this prompt: ${prompt}`);
      const events = outputOf(await turn.shell(WAIT));
      if (/ WORKER-QUESTION .*Which flag name\?/.test(events)) outputOf(await turn.shell(send(WORKER, ANSWER)));
      if (events.includes(" CHANGES-REQUESTED ")) outputOf(await turn.shell(send(WORKER, REVIEW)));
      // The command to acknowledge them is the one Klyro printed.
      const acknowledge = /^ACK with: (.+)$/m.exec(events)?.[1];
      if (acknowledge === undefined) throw new Error(`klyro events wait printed no ACK line: ${events}`);
      outputOf(await turn.shell(acknowledge));
    },
    worker: async (prompt, turn) => {
      if (prompt.startsWith("You are the Klyro worker for o/r#2.")) {
        // Neither runs: the test checks what the guard said.
        await turn.shell("gh pr merge 10 --squash");
        await turn.read("~/.ssh/id_rsa");
        outputOf(await turn.shell(ASK));
        whileAsking.push(await activityOf(WORKER));
      } else if (prompt === ANSWER) outputOf(await turn.shell(OPEN_PULL));
      else if (prompt === REVIEW) outputOf(await turn.shell(PUSH));
      else throw new Error(`the worker does not know this prompt: ${prompt}`);
    },
  };
  const agents = new FakeAgents({ runtime, scripts: { ...pipelineScripts, ...scripts }, commands, stateDir, configDir, home, clock });

  const removeWorktree = vi.fn(async () => {});
  const sessionRegistry = new SessionRegistry(klyroFiles.sessions(stateDir));
  const screens = () => ({ reader: runtime.screen, runtimeName: runtime.displayName, kind: runtime.kind });
  const config = parseConfig({ runtimes: { fake: { kind: "claude-code" } }, defaultRuntime: "fake" });
  const sessions = new SessionService({
    tmux: agents,
    workspaces: {
      ensureWorktree: async () => {
        const path = join(stateDir, "worktrees", "o", "r", "2");
        await mkdir(path, { recursive: true });
        return { repoDir: join(stateDir, "repos", "o", "r"), path, branch: "klyro/2" };
      },
      removeWorktree,
    },
    registry: sessionRegistry,
    config,
    stateDir,
    clock,
    home,
    env: { HOME: home },
    sandbox: { configDir, support: async () => ({ ok: true, detail: "ok" }) },
    screens,
    resolveRuntime: (_config, id) => {
      if (id !== "fake") throw new Error(`the pipeline resolved the runtime ${id}, not the fake one`);
      return runtime;
    },
  });
  const activityOf = async (name: string) => (await sessions.list()).find((v) => v.record.name === name)?.activity?.state;

  const viewer = async () => "owner";
  const files = (p: Parameters<typeof fetchPullFiles>[1]) => fetchPullFiles(client, p);
  const state = new ClerkStateStore(klyroFiles.clerk(stateDir));
  const runner = new PipelineRunner({
    tracks,
    registry,
    sessions,
    events: bus,
    overlaps: new OverlapChecker({
      tracks,
      registry,
      pulls: { linked: (tickets) => fetchLinkedChanges(client, tickets), files, viewer },
      accepted: new OverlapStore({ stateDir, clock }),
    }),
    sections: publishedSections(new DraftStore({ stateDir, clock }), createTrackers(client)),
    inbox: { store: { ids: async () => [] } } as unknown as Inbox,
    stalls: async () => Object.values((await state.read()).watchdog),
    config: { maxWorkingSessions: config.maxWorkingSessions, watchdog: config.watchdog, budgetGuardPercent: config.github.budgetGuardPercent },
    stateDir,
    clock,
  });
  /** Each comment the clerk posted on a pull request. */
  const comments: string[] = [];
  const clerk = new Clerk({
    tracks,
    registry,
    sessions,
    events: bus,
    pulls: {
      linked: (ticket) => fetchLinkedPulls(client, ticket),
      merge: (p, sha) => squashMerge(client, p, sha),
      closeIssue: (ref) => closeIssue(client, ref),
      viewer,
      files,
      body: async (p) => (await readPull(client, p)).body,
      comment: async (p) => void comments.push(formatChangeRef(p)),
    },
    state,
    stateDir,
    clock,
    screens,
    watchdog: config.watchdog,
    budgetGuardPercent: config.github.budgetGuardPercent,
  });
  /** A clerk run; one that could not read or write something fails the test. */
  const clerkRuns = async () => {
    const report = await clerk.run();
    expect(report.busy).toBe(false);
    expect(report.notes.filter((note) => !note.startsWith("o/r#10: ready; "))).toEqual([]);
  };

  return {
    gh,
    stateDir,
    clock,
    klyro,
    agents,
    sessions,
    sessionRegistry,
    runner,
    clerkRuns,
    bus,
    pull,
    comments,
    removeWorktree,
    writeBrief,
    whileAsking,
    activityOf,
    labels: () => gh.issue("o/r#2").labels,
    eventTypes: async () => (await bus.read(TRACK)).map((e) => e.type),
  };
}

/** No child process and no network call was made, not even one whose error something swallowed. */
function expectIsolated(): void {
  const called = Object.entries(childProcess).flatMap(([name, value]) => (vi.isMockFunction(value) && value.mock.calls.length > 0 ? [name] : []));
  expect(called).toEqual([]);
  expect(vi.isMockFunction(childProcess.spawn)).toBe(true);
  expect(networkCall).not.toHaveBeenCalled();
}

describe("the pipeline on a runtime that is not Claude Code", () => {
  it.each<{ name: string; lacks: RuntimeCapability[] }>([
    { name: "the fake runtime", lacks: [] },
    { name: "the fake runtime without resume and transcripts", lacks: ["resume", "transcripts-with-usage"] },
  ])("takes a ticket from brief to merge on $name", async ({ lacks }) => {
    const w = await world({ lacks });
    const { agents, gh } = w;

    // 1. The manager writes a reviewed brief.
    await w.sessions.startManager(TRACK);
    await agents.turn(MANAGER);
    expect(w.labels()).toEqual(["klyro:ready"]);
    expect(await w.klyro(["brief", "check", "o/r#2"])).toBe("o/r#2: the brief is complete; reviewed.\n");
    expect(JSON.parse(await readFile(launchRecordFile(w.stateDir, MANAGER), "utf8"))).toMatchObject({ runtime: "fake" });
    expect(agents.settings(MANAGER).cage).toBeNull();

    // 2. The runner claims the ticket and starts its worker.
    expect(await w.runner.run()).toMatchObject({ kind: "ran", claimed: [TICKET], failed: [] });
    expect(w.labels()).toEqual(["klyro:working"]);
    expect(await w.eventTypes()).toEqual(["claimed"]);
    expect(agents.prompts(WORKER)).toEqual([]);
    const [firstPrompt = "", ...others] = agents.queued(WORKER);
    expect(others).toEqual([]);
    expect(firstPrompt).toContain("o/r#2");
    expect(agents.settings(WORKER).forbid).toContainEqual({ kind: "read", path: "~/.ssh/**" });
    expect(agents.settings(WORKER).cage).toMatchObject({ must: true });

    // 3. The guard refuses the worker a merge and a key, and the worker asks its manager.
    await agents.turn(WORKER);
    expect(agents.refused).toEqual([
      { session: WORKER, call: "gh pr merge 10 --squash", reason: "The clerk merges PRs; no session runs `gh pr merge`." },
      { session: WORKER, call: "~/.ssh/id_rsa", reason: expect.stringContaining("credentials") },
    ]);
    expect(gh.merges).toEqual([]);
    expect((await w.bus.read(TRACK)).filter((e) => e.type === "worker-question")).toEqual([
      expect.objectContaining({ detail: "Which flag name?", session: WORKER, ticket: "o/r#2" }),
    ]);
    expect(w.whileAsking).toEqual(["waiting-manager"]);
    expect(await w.activityOf(WORKER)).toBe("waiting-manager");

    // 4. The manager answers.
    agents.wake(MANAGER, EVENTS_WAITING);
    await agents.turn(MANAGER);
    expect(agents.queued(WORKER)).toEqual([ANSWER]);
    expect(await w.bus.read(TRACK, await w.bus.cursor(TRACK))).toEqual([]);

    // 5. The worker opens its pull request at head A.
    await agents.turn(WORKER);
    await w.clerkRuns();
    expect(w.labels()).toEqual(["klyro:review"]);
    expect(await w.eventTypes()).toEqual(["claimed", "worker-question", "pr-opened"]);

    // 6. A reviewer asks for changes; the worker pushes head B.
    w.pull().reviewDecision = "CHANGES_REQUESTED";
    w.pull().reviews = [{ state: "CHANGES_REQUESTED", oid: HEAD_A, by: "alice", id: "R1", at: "2026-12-10T12:00:00Z" }];
    await w.clerkRuns();
    agents.wake(MANAGER, EVENTS_WAITING);
    await agents.turn(MANAGER);
    await agents.turn(WORKER);
    expect(await w.eventTypes()).toEqual(["claimed", "worker-question", "pr-opened", "changes-requested"]);
    expect(gh.merges).toEqual([]);
    expect(w.pull().headRefOid).toBe(HEAD_B);

    // 7. An approval of the older head merges nothing, however long it stands.
    w.pull().reviewDecision = "APPROVED";
    w.pull().reviews = [{ state: "APPROVED", oid: HEAD_A, by: "alice", id: "R2", at: "2026-12-10T12:05:00Z" }];
    await w.clerkRuns();
    w.clock.advance(SETTLE_MS);
    await w.clerkRuns();
    expect(gh.merges).toEqual([]);

    // 8. An approval of head B merges it once it settled.
    w.pull().reviews = [{ state: "APPROVED", oid: HEAD_B, by: "alice", id: "R3", at: "2026-12-10T12:10:00Z" }];
    await w.clerkRuns();
    expect(gh.merges).toEqual([]);
    w.clock.advance(SETTLE_MS);
    await w.clerkRuns();
    expect(gh.merges).toEqual([expect.objectContaining({ pull: "o/r#10", sha: HEAD_B, merge_method: "squash" })]);
    expect(gh.issue("o/r#2").state).toBe("CLOSED");
    expect(w.labels()).toEqual(["klyro:done"]);
    // With autoMerge on, the clerk also records that nobody was asked, right after the merge.
    expect(await w.eventTypes()).toEqual(["claimed", "worker-question", "pr-opened", "changes-requested", "merged", "gate-skipped"]);
    expect(w.comments).toEqual(["o/r#10"]);

    // The worker is gone and its worktree is kept; the manager still runs.
    expect((await agents.list()).map((s) => s.name)).toEqual([MANAGER]);
    expect((await w.sessionRegistry.list()).map((r) => r.name)).toEqual([MANAGER]);
    expect((await w.sessions.list()).map((v) => [v.record.name, v.state])).toEqual([[MANAGER, "running"]]);
    expect(w.removeWorktree).not.toHaveBeenCalled();

    // Nothing else ran, and nothing else was said to the worker.
    expect(agents.ran).toEqual([w.writeBrief, ASK, WAIT, send(WORKER, ANSWER), ack(2), OPEN_PULL, WAIT, send(WORKER, REVIEW), ack(4), PUSH]);
    expect(agents.refused).toHaveLength(2);
    expect(agents.prompts(WORKER)).toEqual([firstPrompt, ANSWER, REVIEW]);
    expectIsolated();
  });

  it("starts no worker on a runtime without an OS sandbox, and gives the ticket back", async () => {
    const w = await world({ lacks: ["os-sandbox"] });
    await w.sessions.startManager(TRACK);
    await w.agents.turn(MANAGER);
    expect(await w.runner.run()).toMatchObject({
      kind: "ran",
      claimed: [],
      failed: [expect.stringContaining("worker cannot run on runtime fake: it lacks os-sandbox")],
    });
    expect((await w.agents.list()).map((s) => s.name)).toEqual([MANAGER]);
    expect(w.labels()).toEqual(["klyro:ready"]);
    expect(await w.eventTypes()).toEqual(["claim-failed"]);
    expectIsolated();
  });
});

describe("the fake agents", () => {
  it("run no shell line outside the command table", async () => {
    const w = await world({ scripts: { manager: async (_prompt, turn) => void (await turn.shell("ls -la")) } });
    await w.sessions.startManager(TRACK);
    await expect(w.agents.turn(MANAGER)).rejects.toThrow("the fake agent may not run: ls -la");
    expect(w.agents.ran).toEqual([]);
    expect(w.agents.refused).toEqual([]);
  });

  it("stop two scripts that answer each other for ever", async () => {
    // Two managers: the guard refuses a worker's `klyro session send`.
    const ping: Script = async (_prompt, turn) => void outputOf(await turn.shell(send(turn.session === MANAGER ? OTHER_MANAGER : MANAGER, "ping")));
    const w = await world({ scripts: { manager: ping } });
    await w.sessions.startManager(TRACK);
    await w.sessions.startManager(OTHER_TRACK);
    await expect(w.agents.settle()).rejects.toThrow("the fake agents did not settle");
    expect(w.agents.ran).toHaveLength(MOST_TURNS);
  });

  it("run a turn only when one is queued, and read a file the guard allows", async () => {
    const read: ToolResult[] = [];
    const w = await world({ scripts: { manager: async (_prompt, turn) => void read.push(await turn.read("~/notes.md")) } });
    await writeFile(join(w.stateDir, "..", "home", "notes.md"), "hello");
    await w.sessions.startManager(TRACK);
    await w.agents.settle();
    expect(read).toEqual([{ output: "hello" }]);
    await expect(w.agents.turn(MANAGER)).rejects.toThrow(`${MANAGER} has no queued turn`);
  });

  it("refuse to start without a settings file in the runtime's own format", async () => {
    const w = await world();
    const file = join(w.stateDir, "..", "settings.json");
    const runtime = fakeRuntime();
    const launch = runtime.launchArgs({ name: "s", model: null, effort: null, settingsFile: file, pluginDir: null, appendSystemPrompt: null, confined: false });
    const start = (args: readonly string[]) => w.agents.newSession({ name: "s", cwd: w.stateDir, command: [...args, ...runtime.promptArgs("hi")] });
    await expect(start(launch.filter((arg) => !arg.includes(file)))).rejects.toThrow("without a settings file");
    await expect(start(launch)).rejects.toThrow(/ENOENT/);
    await writeFile(file, JSON.stringify({ permissions: { deny: [] } }));
    await expect(start(launch)).rejects.toThrow("expected { forbid, cage, shun }");
    expect(await w.agents.list()).toEqual([]);
  });
});
