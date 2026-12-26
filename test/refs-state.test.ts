/**
 * Klyro's state as it is on disk today, read and written back through each
 * store, and the names Klyro derives from a ref. The fixture in
 * test/fixtures/state-157/ and the golden text under its golden/ folder were
 * made on main before refs became provider-neutral (klyro-sh/klyro#157): this
 * suite proves that change keeps every file, name and printed answer the same.
 */
import { cp, mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { parseConfig } from "../src/config.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus, trackKey } from "../src/events/bus.js";
import { FindingStore } from "../src/findings.js";
import { Janitor, listWorktreeFolders } from "../src/janitor/janitor.js";
import { acceptQuestionId } from "../src/pipeline/acceptance.js";
import { mergeQuestionId } from "../src/pipeline/clerk.js";
import { OverlapStore, overlapsFile } from "../src/pipeline/overlaps.js";
import { ClerkStateStore, emptyState } from "../src/pipeline/state.js";
import { worktreePathIn, Workspaces } from "../src/sessions/git.js";
import { SessionRegistry } from "../src/sessions/registry.js";
import { SessionService, type TmuxHost, type WorkspaceHost } from "../src/sessions/service.js";
import type { NewSessionOptions, TmuxSession } from "../src/sessions/tmux.js";
import { parseBrief, withBrief } from "../src/tickets/brief.js";
import { parseChangeRef, parseTicketRef } from "../src/refs.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const FIXTURE = join(import.meta.dirname, "fixtures", "state-157");
const ref = parseTicketRef;

/** The fixture copied into fresh config and state folders. */
async function fixture() {
  const paths = await tempPaths();
  await cp(join(FIXTURE, "config"), paths.configDir, { recursive: true });
  await cp(join(FIXTURE, "state"), paths.stateDir, { recursive: true });
  return { paths, clock: new FakeClock() };
}

function golden(name: string): Promise<string> {
  return readFile(join(FIXTURE, "golden", name), "utf8");
}

describe("state on disk, read through each store", () => {
  it("reads tracks.json", async () => {
    const { paths, clock } = await fixture();
    const entries = await new TrackRegistry(join(paths.configDir, "tracks.json"), clock).list();
    expect(entries.map((e) => e.ref)).toEqual([
      parseTicketRef("o/r#1"),
      parseTicketRef("Zed/App#1"),
      parseTicketRef("acme/Lib#1"),
    ]);
    expect(entries[0]?.switches.autoMerge).toBe(true);
    expect(entries[1]?.switches.readyFloor).toBe(3);
  });

  it("reads sessions.json", async () => {
    const { paths, clock } = await fixture();
    const records = await new SessionRegistry(join(paths.stateDir, "sessions.json"), { clock }).list();
    expect(records.map((r) => [r.name, r.role, r.ref, r.track])).toEqual([
      ["klyro-worker-zed-app-10-0f3a2b", "worker", "Zed/App#10", "Zed/App#1"],
      ["klyro-manager-o-r-1-aaaaaa", "manager", "o/r#1", undefined],
    ]);
    expect(records[0]?.worktree).toEqual({ repoDir: "/state/repos/zed/app", path: "/state/worktrees/zed/app/10", branch: "klyro/10" });
  });

  it("reads a decision record, its refs in lower case", async () => {
    const { paths, clock } = await fixture();
    const store = new DecisionStore({ dir: join(paths.stateDir, "decisions"), clock });
    const decision = await store.get("d-157");
    expect([decision.posted.track, decision.posted.ticket, decision.posted.pr]).toEqual(["o/r#1", "o/r#2", "o/r#30"]);
    expect(decision.digest).toBe("abae3dab2ef01c9d88bef47f752945b0b8d25fce29abcd6a4a37315d04e1e855");
    expect((await store.list({ track: "O/R#1" })).map((d) => d.posted.id)).toEqual(["d-157"]);
    expect((await store.list({ pr: "o/r#30" })).map((d) => d.posted.id)).toEqual(["d-157"]);
    expect(await store.list({ track: "o/r#2" })).toEqual([]);
  });

  it("reads findings.json", async () => {
    const { paths, clock } = await fixture();
    const findings = await new FindingStore({ stateDir: paths.stateDir, clock }).list();
    expect(findings.map((f) => [f.id, f.repo, f.file, f.line, f.seen[0]?.ticket])).toEqual([["N-8ddc3c", "zed/app", "src/a.ts", 3, "Zed/App#10"]]);
  });

  it("reads overlaps.json", async () => {
    const { paths, clock } = await fixture();
    const { accepted, problem } = await new OverlapStore({ stateDir: paths.stateDir, clock }).read();
    expect(problem).toBeUndefined();
    expect(accepted.map((e) => [e.pair, e.reason])).toEqual([
      [["acme/lib#5", "acme/lib#7"], "tests only"],
      [["zed/app#10", "zed/app#11"], "one renames"],
    ]);
  });

  it("reads the clerk's state", async () => {
    const { paths } = await fixture();
    const state = await new ClerkStateStore(join(paths.stateDir, "clerk.json")).read();
    expect(state.tickets).toEqual({
      "zed/app#10": { track: "Zed/App#1", status: "working", closed: false, ciPending: true },
      "o/r#12": { track: "o/r#1", status: "done", closed: true, ciPending: false },
    });
    expect(Object.keys(state.pullHeads)).toEqual(["o/r#12"]);
    expect(Object.keys(state.approvals)).toEqual(["o/r#30@0123456789abcdef0123456789abcdef01234567"]);
  });

  it("reads a track's events and its cursor, by any case of the track", async () => {
    const { paths, clock } = await fixture();
    const bus = new EventBus({ dir: join(paths.stateDir, "events"), clock });
    for (const track of ["o/r#1", "O/R#1"]) {
      expect((await bus.read(parseTicketRef(track))).map((e) => [e.id, e.type, e.track, e.ticket, e.pr])).toEqual([
        [1, "claimed", "o/r#1", "o/r#12", undefined],
        [2, "pr-opened", "o/r#1", "o/r#12", "o/r#30"],
        [3, "merged", "o/r#1", "o/r#12", "o/r#30"],
      ]);
      expect(await bus.cursor(parseTicketRef(track))).toBe(2);
    }
  });
});

describe("state written back through each store", () => {
  it("keeps tracks.json byte for byte", async () => {
    const { paths, clock } = await fixture();
    const file = join(paths.configDir, "tracks.json");
    const before = await readFile(file, "utf8");
    await new TrackRegistry(file, clock).setSwitch(parseTicketRef("o/r#1"), "autoMerge", "true");
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("keeps overlaps.json byte for byte", async () => {
    const { paths, clock } = await fixture();
    const before = await readFile(overlapsFile(paths.stateDir), "utf8");
    await new OverlapStore({ stateDir: paths.stateDir, clock }).accept(parseTicketRef("Zed/App#11"), parseTicketRef("zed/app#10"), "one renames");
    expect(await readFile(overlapsFile(paths.stateDir), "utf8")).toBe(before);
  });

  it("keeps the decision record byte for byte", async () => {
    const { paths, clock } = await fixture();
    const file = join(paths.stateDir, "decisions", "d-157.json");
    const before = await readFile(file, "utf8");
    await new DecisionStore({ dir: join(paths.stateDir, "decisions"), clock }).setBlindPick("d-157", { state: "pending" });
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("keeps the clerk's state byte for byte", async () => {
    const { paths, clock } = await fixture();
    const file = join(paths.stateDir, "clerk.json");
    const before = await readFile(file, "utf8");
    const store = new ClerkStateStore(file);
    await store.write(await store.read(), clock.now());
    expect(await readFile(file, "utf8")).toBe(before);
  });
});

/** A tmux server in memory: enough to start a manager and read its folder. */
class FakeTmux implements TmuxHost {
  readonly sessions = new Map<string, TmuxSession & { options: NewSessionOptions }>();
  async newSession(options: NewSessionOptions): Promise<void> {
    this.sessions.set(options.name, { name: options.name, alive: true, createdAt: "", options });
  }
  async list(): Promise<TmuxSession[]> {
    return [...this.sessions.values()];
  }
  async send(): Promise<void> {}
  async capture(): Promise<string> {
    return "";
  }
  async kill(name: string): Promise<boolean> {
    return this.sessions.delete(name);
  }
  attachCommand(name: string): readonly string[] {
    return ["tmux", "attach", name];
  }
}

const noWorkspaces: WorkspaceHost = {
  ensureWorktree: async () => {
    throw new Error("not used");
  },
  removeWorktree: async () => {},
};

describe("names derived from Owner/Repo.x#12", () => {
  const ticket = ref("Owner/Repo.x#12");

  it("keeps the worktree folder, branch, session names and events file", () => {
    expect(worktreePathIn("/state", ticket)).toBe("/state/worktrees/owner/repo.x/12");
    expect(new Workspaces(fakeRunner(() => undefined).run, "/state").branchFor(ticket)).toBe("klyro/12");
    expect(SessionService.nameFor("worker", ticket)).toBe("klyro-worker-owner-repo-x-12-07dc01");
    expect(SessionService.nameFor("manager", ticket)).toBe("klyro-manager-owner-repo-x-12-07dc01");
    expect(trackKey(parseTicketRef("Owner/Repo.x#12"))).toBe("owner__repo.x__12");
  });

  it("keeps the manager's folder", async () => {
    const stateDir = await tempDir();
    const svc = new SessionService({
      tmux: new FakeTmux(),
      workspaces: noWorkspaces,
      registry: new SessionRegistry(join(stateDir, "sessions.json")),
      config: parseConfig({}),
      stateDir,
      clock: new FakeClock(),
    });
    const view = await svc.startManager(ticket, { prompt: "go" });
    expect(view.record.cwd).toBe(`${stateDir}/managers/owner/repo.x/12`);
  });

  it("keeps the ids of the clerk's accept and merge questions", () => {
    expect(acceptQuestionId(parseTicketRef("Owner/Repo.x#12"), { id: 987654, sha256: "ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef0123456789" })).toBe(
      "accept-12-07dc01624b-987654-abcdef012345",
    );
    expect(mergeQuestionId({ ref: parseChangeRef("Owner/Repo.x#12"), headSha: "0123456789ABCDEF0123456789abcdef01234567" })).toBe("merge-12-07dc01624b-0123456789ab");
  });
});

describe("printed answers on the fixture", () => {
  /** Ready and working tickets in two repos, every brief naming src/a.ts. */
  function github(): FakeGitHub {
    const gh = new FakeGitHub();
    const brief = withBrief("", parseBrief(["## Goal", "", "Change `src/a.ts`.", "", "## Acceptance", "", "- a test passes", "", "## Out of scope", "", "None.", "", "## Accepted edge cases", "", "None."].join("\n")));
    gh.addIssue("o/r#1", { subIssues: [], labels: ["klyro:track"] });
    gh.addIssue("Zed/App#1", { subIssues: ["Zed/App#10", "Zed/App#11", "Zed/App#12"], labels: ["klyro:track"] });
    gh.addIssue("acme/Lib#1", { subIssues: ["acme/Lib#5", "acme/Lib#7"], labels: ["klyro:track"] });
    for (const [t, status] of [["Zed/App#10", "working"], ["Zed/App#11", "ready"], ["Zed/App#12", "ready"], ["acme/Lib#5", "ready"], ["acme/Lib#7", "ready"]] as const) {
      gh.addIssue(t, { labels: [`klyro:${status}`], body: brief });
    }
    return gh;
  }

  async function cli() {
    const { paths, clock } = await fixture();
    const gh = github();
    return async (...argv: string[]) => {
      let output = "";
      const program = buildProgram({
        env: { GITHUB_TOKEN: "t" },
        paths,
        run: fakeRunner(() => undefined).run,
        out: (text) => {
          output += text;
        },
        fail: () => {
          throw new Error(`klyro ${argv.join(" ")} failed: ${output}`);
        },
        interactive: async () => 0,
        github: { fetch: gh.fetch, throttle: false },
        clock,
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", ...argv]);
      return output;
    };
  }

  it("prints the same text for track list, events show, decision show and overlaps", async () => {
    const klyro = await cli();
    expect(await klyro("track", "list", "--json")).toBe(await golden("track-list.txt"));
    expect(await klyro("events", "show", "o/r#1", "--json")).toBe(await golden("events-show.txt"));
    expect(await klyro("decision", "show", "d-157", "--json")).toBe(await golden("decision-show.txt"));
    expect(await klyro("overlaps", "--json")).toBe(await golden("overlaps.txt"));
  });
});

describe("the janitor's worktree folders", () => {
  /** Folders Klyro made (o/r/12) and three it never makes. */
  async function sweeper() {
    const stateDir = await tempDir();
    const folders = ["o/r/12", "o/r/012", "o/r/0", "-x/r/1"].map((f) => join(stateDir, "worktrees", ...f.split("/")));
    for (const folder of folders) await mkdir(folder, { recursive: true });
    const registry = new SessionRegistry(join(stateDir, "sessions.json"));
    const janitor = new Janitor({
      run: fakeRunner(() => ({ code: 1, stderr: "not here" })).run,
      stateDir,
      clock: new FakeClock(),
      config: parseConfig({}).janitor,
      sessions: { list: async () => [] },
      registry,
      clerkState: async () => emptyState(),
      tracks: async () => new Map([["o/r#1", false]]),
      findings: new FindingStore({ stateDir, clock: new FakeClock() }),
    });
    return { janitor, folders, stateDir };
  }

  it("takes only a folder whose names the parser reads, with the ticket and session as before", async () => {
    const { stateDir, folders } = await sweeper();
    const found = await listWorktreeFolders(join(stateDir, "worktrees"));
    expect(found.map(({ path, ticket, session }) => ({ path, ticket, session }))).toEqual([
      { path: folders[0], ticket: "o/r#12", session: "klyro-worker-o-r-12-58f7d7" },
    ]);
  });

  it("leaves the other folders on disk after a run", async () => {
    const { janitor, folders } = await sweeper();
    const report = await janitor.sweep({ force: true });
    expect(report.kept.map((k) => k.path)).toEqual([folders[0]]);
    for (const folder of folders) expect((await stat(folder)).isDirectory()).toBe(true);
  });
});
