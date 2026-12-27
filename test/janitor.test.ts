import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sentFile } from "../src/away.js";
import { parseConfig } from "../src/config.js";
import type { KlyroEvent, NewEvent } from "../src/events/bus.js";
import { type Runner, runProcess } from "../src/exec.js";
import { findingsFile, FindingStore } from "../src/findings.js";
import { janitorStatusLines } from "../src/commands/janitor.js";
import { cleanEndedSession, formatBytes, formatJanitorReport, Janitor, type JanitorDeps, readJanitorState, trackClosures, withoutFinishedRebases } from "../src/janitor/janitor.js";
import { emptyState } from "../src/pipeline/state.js";
import { egressFile } from "../src/egress/session-file.js";
import { Workspaces } from "../src/sessions/git.js";
import { cloneProblem, driverOff, guardRepo, SAFE_GIT_CONFIG, safeGitEnv } from "../src/sessions/safe-git.js";
import { SessionRegistry, type SessionRecord } from "../src/sessions/registry.js";
import { activityFile, recordActivity } from "../src/sessions/activity.js";
import { awaitsRestore } from "../src/sessions/restore.js";
import { exitedFile, SessionService, type SessionState, type SessionView } from "../src/sessions/service.js";
import type { TrackEntry } from "../src/tracks/registry.js";
import { parseTicketRef, type TicketRef } from "../src/refs.js";
import { FakeClock, tempDir } from "./helpers.js";

const DAY = 24 * 60 * 60_000;
const name = (ref: string) => SessionService.nameFor("worker", parseTicketRef(ref));
/** A fake commit id: git ids are 40 hex digits. */
const sha = (s: string) => s.padEnd(40, "0");

interface Tree {
  dirty?: number;
  head: string;
  /** Commits not on any remote branch or PR head. */
  unpushed?: number;
  /** Ignored entries `git status --ignored` lists. */
  ignored?: string[];
  /** HEAD's reflog, and how many of those commits nothing holds. */
  reflog?: string[];
  detachedUnheld?: number;
  /** A gitlink in the index. */
  submodule?: boolean;
}

/**
 * A fake machine for the janitor: git answers from `trees` and `branches`,
 * docker from `docker`, du gives each folder 1 MB. Worktree records are real
 * files, as git writes them, so the janitor's pointer checks run for real.
 */
class World {
  readonly calls: string[][] = [];
  readonly trees = new Map<string, Tree>();
  /** `klyro/<n>` branches of o/r, with their tips. */
  readonly branches = new Map<string, string>();
  /** Pairs `a..b` where a is an ancestor of b. */
  readonly ancestors = new Set<string>();
  readonly unpushedBranches = new Map<string, number>();
  docker: "absent" | "down" | { containers: unknown[]; networks: unknown[]; volumes: unknown[]; images: unknown[] } = "absent";
  readonly removed: string[] = [];
  onCall: ((args: readonly string[]) => void) | undefined;
  du: ((path: string) => { code: number; stdout: string; stderr: string }) | undefined;
  readonly envs: Array<NodeJS.ProcessEnv | undefined> = [];

  constructor(readonly stateDir: string) {}

  get repo(): string {
    return join(this.stateDir, "repos", "o", "r");
  }

  wt(n: number): string {
    return join(this.stateDir, "worktrees", "o", "r", String(n));
  }

  admin(n: number): string {
    return join(this.repo, ".git", "worktrees", String(n));
  }

  /** A Linear ticket's worktree and branch, as `Workspaces` names them. */
  async addLinearWorktree(id: string, tree: Tree): Promise<string> {
    const path = join(this.stateDir, "worktrees", "o", "r", "acme", id);
    const admin = join(this.repo, ".git", "worktrees", id);
    await mkdir(path, { recursive: true });
    await mkdir(admin, { recursive: true });
    await writeFile(join(admin, "gitdir"), `${path}/.git\n`);
    await writeFile(join(admin, "commondir"), "../..\n");
    await writeFile(join(admin, "HEAD"), `ref: refs/heads/klyro/${id}\n`);
    await writeFile(join(path, ".git"), `gitdir: ${admin}\n`);
    this.trees.set(path, { ...tree, head: sha(tree.head) });
    this.branches.set(`klyro/${id}`, sha(tree.head));
    return path;
  }

  async addWorktree(n: number, tree: Tree): Promise<void> {
    await mkdir(this.wt(n), { recursive: true });
    await mkdir(this.admin(n), { recursive: true });
    await writeFile(join(this.admin(n), "gitdir"), `${this.wt(n)}/.git\n`);
    await writeFile(join(this.admin(n), "commondir"), "../..\n");
    await writeFile(join(this.admin(n), "HEAD"), `ref: refs/heads/klyro/${n}\n`);
    await writeFile(join(this.wt(n), ".git"), `gitdir: ${this.admin(n)}\n`);
    this.trees.set(this.wt(n), { ...tree, head: sha(tree.head) });
    this.branches.set(`klyro/${n}`, sha(tree.head));
  }

  readonly run: Runner = async (program, args, options) => {
    this.calls.push([program, ...args]);
    this.envs.push(options?.env);
    this.onCall?.(args);
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    if (program === "du") return this.du?.(args[1] ?? "") ?? ok(`1000\t${args[1]}`);
    if (program === "docker") return this.dockerCall(args);
    if (program !== "git") return { code: 127, stdout: "", stderr: `${program}: not found` };
    if (args[0] === "config") return ok();
    const workTree = args.find((a) => a.startsWith("--work-tree="))?.slice("--work-tree=".length);
    const rest: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i] ?? "";
      if (a.startsWith("--git-dir=") || a.startsWith("--work-tree=")) continue;
      if (a === "-c") {
        i++;
        continue;
      }
      rest.push(a);
    }
    const tree = workTree !== undefined ? this.trees.get(workTree) : undefined;
    const cmd = rest.join(" ");
    if (cmd === "worktree list --porcelain") {
      return ok(
        [`worktree ${this.repo}`, "branch refs/heads/main", "", ...[...this.trees.keys()].flatMap((p) => [`worktree ${p}`, `branch refs/heads/klyro/${p.split("/").at(-1)}`, ""])].join("\n"),
      );
    }
    if (cmd === "worktree prune") return ok();
    if (rest[0] === "worktree" && rest[1] === "remove") {
      const path = rest[2] ?? "";
      this.trees.delete(path);
      await rm(path, { recursive: true, force: true });
      this.removed.push(`worktree ${path}`);
      return ok();
    }
    if (rest[0] === "ls-files") return ok(tree?.submodule === true ? `160000 ${sha("5b")} 0\tsub\n` : `100644 ${sha("f1")} 0\tf\n`);
    if (rest[0] === "status") {
      const lines = [...Array.from({ length: tree?.dirty ?? 0 }, (_, i) => `?? f${i}`), ...(tree?.ignored ?? []).map((p) => `!! ${p}`)];
      return ok(lines.join("\n"));
    }
    if (cmd === "rev-parse --verify HEAD") return tree === undefined ? { code: 128, stdout: "", stderr: "no" } : ok(`${tree.head}\n`);
    if (rest[0] === "rev-parse" && rest[2]?.startsWith("refs/heads/")) {
      const tip = this.branches.get(rest[2].slice("refs/heads/".length));
      return tip === undefined ? { code: 128, stdout: "", stderr: "no" } : ok(`${tip}\n`);
    }
    if (rest[0] === "log" && rest[1] === "-g") return ok((rest[3] === "HEAD" ? (tree?.reflog ?? []).map(sha) : []).join("\n"));
    if (rest[0] === "rev-list") {
      const not = rest.indexOf("--not");
      const shas = rest.slice(3, not);
      const heads = rest.slice(not + 1).filter((a) => !a.startsWith("--"));
      if (rest.includes("--branches")) return ok(`${tree?.detachedUnheld ?? 0}\n`);
      const [one = ""] = shas;
      if (heads.some((h) => h === one || this.ancestors.has(`${one}..${h}`))) return ok("0\n");
      const owner = [...this.trees.values()].find((t) => t.head === one);
      return ok(`${owner?.unpushed ?? this.unpushedBranches.get(one) ?? 0}\n`);
    }
    if (rest[0] === "for-each-ref") return ok([...this.branches].map(([b, s]) => `${b} ${s}`).join("\n"));
    if (rest[0] === "branch" && rest[1] === "-D") {
      this.branches.delete(rest[2] ?? "");
      this.removed.push(`branch ${rest[2]}`);
      return ok();
    }
    if (rest[0] === "fetch") return ok();
    return { code: 1, stdout: "", stderr: `unexpected git ${cmd}` };
  };

  private dockerCall(args: readonly string[]) {
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    if (this.docker === "absent") return { code: 127, stdout: "", stderr: "docker: not found" };
    if (this.docker === "down") return { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
    const d = this.docker;
    const key = (x: unknown) => String((x as Record<string, unknown>).Id ?? (x as Record<string, unknown>).Name);
    const cmd = args.join(" ");
    if (args[0] === "version") return ok("27.0.1\n");
    if (cmd === "ps -aq --no-trunc") return ok(d.containers.map(key).join("\n"));
    if (cmd === "network ls -q --no-trunc") return ok(d.networks.map(key).join("\n"));
    if (cmd === "volume ls -q") return ok(d.volumes.map(key).join("\n"));
    if (cmd === "image ls -aq --no-trunc") return ok(d.images.map(key).join("\n"));
    if (args[1] === "inspect") {
      const list = { container: d.containers, network: d.networks, volume: d.volumes, image: d.images }[args[0] as "container"] ?? [];
      const wanted = new Set(args.slice(2));
      return ok(JSON.stringify(list.filter((x) => wanted.has(key(x)))));
    }
    if (args[0] === "rm") {
      this.removed.push(`container ${args.at(-1)}`);
      return ok();
    }
    if (args[1] === "rm") {
      this.removed.push(`${args[0]} ${args[2]}`);
      return ok();
    }
    return { code: 1, stdout: "", stderr: `unexpected docker ${cmd}` };
  }
}

type Tickets = Record<string, { status: string; closed?: boolean }>;

interface SetupOptions {
  tickets?: Tickets;
  heads?: Record<string, string[]>;
  live?: string[];
  config?: Record<string, unknown>;
  events?: KlyroEvent[];
  /** The state folder is reached through a symlink, as /var is on macOS. */
  symlinked?: boolean;
  /** Registered tracks and whether each is closed; by default `o/r#100`, open. */
  tracks?: () => Promise<ReadonlyMap<string, boolean>>;
}

async function setup(options: SetupOptions = {}) {
  let stateDir = await tempDir();
  if (options.symlinked === true) {
    const link = join(await tempDir(), "state");
    await symlink(stateDir, link);
    stateDir = link;
  }
  await mkdir(join(stateDir, "repos", "o", "r", ".git"), { recursive: true });
  const world = new World(stateDir);
  const clock = new FakeClock();
  const registry = new SessionRegistry(join(stateDir, "sessions.json"));
  const events: Array<{ track: TicketRef; events: NewEvent[] }> = [];
  let live = new Set(options.live ?? []);
  const sessions = {
    list: async (): Promise<SessionView[]> => {
      const records = await registry.list();
      const views = records.map((record) => ({ record, state: (live.has(record.name) ? "running" : "gone") as SessionState }));
      for (const n of live) if (!records.some((r) => r.name === n)) views.push({ record: worker(n), state: "running" });
      return views;
    },
  };
  const clerk = emptyState();
  for (const [ticket, info] of Object.entries(options.tickets ?? {})) {
    clerk.tickets[ticket] = { track: "o/r#100", status: info.status, closed: info.closed ?? false, ciPending: false };
  }
  for (const [ticket, heads] of Object.entries(options.heads ?? {})) clerk.pullHeads[ticket] = { at: clock.now(), heads: heads.map(sha) };
  const deps: JanitorDeps = {
    run: world.run,
    stateDir,
    clock,
    config: parseConfig({ janitor: options.config ?? {} }).janitor,
    sessions,
    registry,
    clerkState: async () => clerk,
    tracks: options.tracks ?? (async () => new Map([["o/r#100", false]])),
    events: {
      append: async (track, list) => {
        events.push({ track, events: [...list] });
        return [];
      },
      read: async () => options.events ?? [],
    },
    findings: new FindingStore({ stateDir, clock }),
  };
  return { stateDir, world, clock, registry, events, clerk, janitor: new Janitor(deps), deps, setLive: (names: string[]) => (live = new Set(names)) };
}

function worker(n: string, ref = "o/r#1", worktree?: string): SessionRecord {
  return {
    name: n,
    role: "worker",
    ref,
    cwd: "/",
    startedAt: "2026-12-01T00:00:00.000Z",
    ...(worktree !== undefined ? { worktree: { repoDir: "/r", path: worktree, branch: "klyro/1" } } : {}),
  };
}

const exists = (path: string) => stat(path).then(() => true, () => false);
const gitCallsOn = (world: World, path: string) => world.calls.filter((c) => c[0] === "git" && c.some((a) => a.includes(path)));

describe("Janitor: worktrees", () => {
  it("lists in a dry run what it would remove and the space it frees, and changes nothing", async () => {
    const { world, janitor, stateDir } = await setup({ tickets: { "o/r#1": { status: "done", closed: true } } });
    await world.addWorktree(1, { head: "a1" });
    const report = await janitor.sweep({ dryRun: true });
    expect(report.actions).toEqual([`would remove worktree ${world.wt(1)} (1.0 MB)`, `would delete branch klyro/1 in ${world.repo}`]);
    expect(report.counts).toMatchObject({ worktrees: 1, branches: 1, bytes: 1_024_000 });
    expect(world.removed).toEqual([]);
    expect(await exists(world.wt(1))).toBe(true);
    expect((await readJanitorState(stateDir)).lastRun).toBeUndefined();
    expect(world.calls.some((c) => c.includes("prune") || c.includes("fetch"))).toBe(false);
  });

  it("removes a finished ticket's pushed worktree and branch, keeps uncommitted or unpushed work, and leaves work in progress", async () => {
    const { world, janitor, stateDir } = await setup({
      tickets: {
        "o/r#1": { status: "done", closed: true },
        "o/r#2": { status: "done", closed: true },
        "o/r#3": { status: "review" },
        "o/r#4": { status: "working" },
        "o/r#6": { status: "done", closed: true },
      },
      // GitHub deleted #6's branch after the merge; its PR head is known.
      heads: { "o/r#6": ["f6"] },
    });
    await world.addWorktree(1, { head: "a1", ignored: ["node_modules/", "packages/web/dist/", "debug.log"] });
    await world.addWorktree(2, { head: "b2", dirty: 2 });
    await world.addWorktree(3, { head: "c3", unpushed: 1 });
    await world.addWorktree(4, { head: "d4", dirty: 1 });
    await world.addWorktree(5, { head: "e5" });
    await world.addWorktree(6, { head: "f5", unpushed: 3 });
    world.ancestors.add(`${sha("f5")}..${sha("f6")}`);
    const report = await janitor.sweep();
    expect(world.removed.filter((r) => r.startsWith("worktree"))).toEqual([`worktree ${world.wt(1)}`, `worktree ${world.wt(6)}`]);
    expect(report.kept.map((k) => [k.ticket, k.reason])).toEqual([
      ["o/r#2", "2 uncommitted changes"],
      ["o/r#3", "1 commit not on GitHub"],
      ["o/r#5", "its ticket is not on a track Klyro reads, so the janitor cannot tell whether it is still needed"],
    ]);
    // #4 is being worked on: not looked at, not even measured.
    expect(world.calls.some((c) => c.some((a) => a.includes(world.wt(4))))).toBe(false);
    expect(world.removed.filter((r) => r.startsWith("branch"))).toEqual(["branch klyro/1", "branch klyro/6"]);
    const state = await readJanitorState(stateDir);
    expect(state.last).toMatchObject({ worktrees: 2, branches: 2 });
    expect(state.kept).toHaveLength(3);
    expect(state.worktrees.count).toBe(4);
    expect(await readFile(join(stateDir, "janitor.log"), "utf8")).toContain(`removed worktree ${world.wt(1)}`);
  });

  it("removes a finished Linear ticket's pushed worktree and branch by the same checks, and leaves folders that are no ticket's alone", async () => {
    const done = { status: "done", closed: true };
    const key = (id: string) => `linear:acme:o/r:${id.toLowerCase()}`;
    const { world, janitor, stateDir } = await setup({
      tickets: { [key("APP-1")]: done, [key("APP-2")]: done, [key("APP-3")]: { status: "working" }, [key("APP-4")]: done, [key("APP-6")]: done },
      heads: { [key("APP-6")]: ["f6"] },
      live: [name("linear:acme:o/r:APP-4")],
    });
    const gone = await world.addLinearWorktree("APP-1", { head: "a1", ignored: ["node_modules/"] });
    await world.addLinearWorktree("APP-2", { head: "b2", dirty: 1 });
    await world.addLinearWorktree("APP-3", { head: "c3" });
    const live = await world.addLinearWorktree("APP-4", { head: "d4" });
    await world.addLinearWorktree("APP-5", { head: "e5" });
    // GitHub deleted its branch after the merge; its PR head is known.
    const merged = await world.addLinearWorktree("APP-6", { head: "f6", unpushed: 3 });
    const others = ["acme/notes", "acme/app-1", "acme/APP-01", "acme/APP-1.bak", "ACME/APP-1", "notes"].map((p) => join(stateDir, "worktrees", "o", "r", p));
    // On a disk that ignores case, two of these name the finished ticket's own folder.
    const sameFolder = await exists(join(stateDir, "worktrees", "o", "r", "acme", "app-1"));
    const strange = sameFolder ? others.filter((p) => !p.endsWith("/app-1") && !p.includes("/ACME/")) : others;
    for (const path of strange) await mkdir(path, { recursive: true });
    const report = await janitor.sweep();
    expect(world.removed.filter((r) => r.startsWith("worktree"))).toEqual([`worktree ${gone}`, `worktree ${merged}`]);
    expect(world.removed.filter((r) => r.startsWith("branch"))).toEqual(["branch klyro/APP-1", "branch klyro/APP-6"]);
    expect(report.kept.map((k) => [k.ticket, k.reason])).toEqual([
      [key("APP-2"), "1 uncommitted change"],
      [key("APP-5"), "its ticket is not on a track Klyro reads, so the janitor cannot tell whether it is still needed"],
    ]);
    expect(await exists(live)).toBe(true);
    for (const path of strange) {
      expect(await exists(path), path).toBe(true);
      expect(world.calls.some((c) => c.includes(path)), path).toBe(false);
    }
  });

  it("keeps a worktree with local-only files or commits made on a detached HEAD", async () => {
    const { world, janitor } = await setup({ tickets: { "o/r#1": { status: "done", closed: true }, "o/r#2": { status: "done", closed: true } } });
    await world.addWorktree(1, { head: "a1", ignored: ["node_modules/", ".env.local", "data/app.sqlite"] });
    await world.addWorktree(2, { head: "b2", reflog: ["b2", "dd"], detachedUnheld: 1 });
    const report = await janitor.sweep();
    expect(report.kept.map((k) => k.reason)).toEqual([
      "local-only files: .env.local, data/app.sqlite",
      "local-only commits: 1 made on a detached HEAD that no branch holds",
    ]);
    // The ignored files' first segments, so the disk check can name what keeps it; none on a kept commit.
    expect(report.kept.map((k) => k.ignored)).toEqual([[".env.local", "data/"], undefined]);
    expect(world.removed).toEqual([]);
  });

  it("saves at most 20 ignored names for a kept worktree and counts the rest apart", async () => {
    const { world, janitor } = await setup({ tickets: { "o/r#1": { status: "done", closed: true } } });
    await world.addWorktree(1, { head: "a1", ignored: Array.from({ length: 25 }, (_, i) => `f${String(i).padStart(2, "0")}.db`) });
    const report = await janitor.sweep();
    expect(report.kept[0]?.ignored).toHaveLength(20);
    expect(report.kept[0]?.ignoredMore).toBe(5);
  });

  it("removes a worktree that holds only a .zuke folder, a disposable cache by default", async () => {
    const { world, janitor } = await setup({ tickets: { "o/r#1": { status: "done", closed: true } } });
    await world.addWorktree(1, { head: "a1", ignored: [".zuke/", "node_modules/"] });
    const report = await janitor.sweep();
    expect(report.kept).toEqual([]);
  });

  it("keeps a worktree with a submodule without asking git for its status", async () => {
    const { world, janitor } = await setup({ tickets: { "o/r#1": { status: "done", closed: true } } });
    await world.addWorktree(1, { head: "a1", submodule: true });
    const report = await janitor.sweep();
    expect(report.kept.map((k) => k.reason)).toEqual(["contains a submodule; look at it and delete it by hand"]);
    expect(world.calls.some((c) => c.includes("status"))).toBe(false);
  });

  it("never follows an altered .git pointer, and runs no git command in such a worktree", async () => {
    const { world, janitor } = await setup({ tickets: { "o/r#1": { status: "done", closed: true }, "o/r#2": { status: "done", closed: true } } });
    await world.addWorktree(1, { head: "a1" });
    await world.addWorktree(2, { head: "b2" });
    await mkdir(join(world.wt(1), "ev", "g"), { recursive: true });
    await writeFile(join(world.wt(1), ".git"), "gitdir: ./ev/g\n");
    // #2's record points its common folder at another repo.
    await writeFile(join(world.admin(2), "commondir"), "../../../../../elsewhere/.git\n");
    const report = await janitor.sweep();
    expect(report.kept.map((k) => k.reason)).toEqual([
      "git pointer altered: its .git does not point at its record in Klyro's clone",
      "git pointer altered: its record does not point back at Klyro's clone",
    ]);
    expect(gitCallsOn(world, world.wt(1))).toEqual([]);
    expect(gitCallsOn(world, world.wt(2))).toEqual([]);
    expect(world.removed).toEqual([]);
  });

  it("runs every git call with an explicit git dir, no hooks or fsmonitor, and no GIT_* variables", async () => {
    const { world, janitor } = await setup({ tickets: { "o/r#1": { status: "done", closed: true } } });
    await world.addWorktree(1, { head: "a1" });
    process.env.GIT_DIR = "/evil";
    try {
      await janitor.sweep();
    } finally {
      delete process.env.GIT_DIR;
    }
    const repoCalls = world.calls.filter((c) => c[0] === "git" && c[1] !== "config");
    expect(repoCalls.length).toBeGreaterThan(3);
    for (const c of repoCalls) {
      expect(c[1]).toMatch(/^--git-dir=/);
      expect(c).toEqual(expect.arrayContaining(["core.hooksPath=/dev/null", "core.fsmonitor=", "core.untrackedCache=false"]));
    }
    const gitEnvs = world.envs.filter((_, i) => world.calls[i]?.[0] === "git");
    expect(gitEnvs.every((e) => e !== undefined && e.GIT_DIR === undefined && e.GIT_ATTR_NOSYSTEM === "1")).toBe(true);
  });

  it("checks again under the lock: a commit made after the scan keeps the worktree", async () => {
    const { world, janitor } = await setup({ tickets: { "o/r#1": { status: "done", closed: true } } });
    await world.addWorktree(1, { head: "a1" });
    let statuses = 0;
    world.onCall = (args) => {
      if (args.includes("status") && ++statuses === 1) {
        const tree = world.trees.get(world.wt(1));
        if (tree !== undefined) tree.unpushed = 1;
      }
    };
    const report = await janitor.sweep();
    expect(report.kept.map((k) => k.reason)).toEqual(["1 commit not on GitHub"]);
    expect(world.removed).toEqual([]);
  });

  it("fetches a finished ticket's PR heads once to clear worktrees merged before PR heads were kept", async () => {
    const merged: KlyroEvent = { id: 1, at: "2026-11-01T00:00:00.000Z", type: "merged", track: "o/r#100", ticket: "o/r#1", pr: "o/r#10", detail: "" };
    const { world, janitor } = await setup({ tickets: { "o/r#1": { status: "done", closed: true }, "o/r#2": { status: "done", closed: true } }, events: [merged] });
    await world.addWorktree(1, { head: "a1", unpushed: 2 });
    await world.addWorktree(2, { head: "b2", unpushed: 1 });
    world.onCall = (args) => {
      if (args.includes("fetch")) {
        const tree = world.trees.get(world.wt(1));
        if (tree !== undefined) tree.unpushed = 0;
      }
    };
    const report = await janitor.sweep();
    const fetches = world.calls.filter((c) => c.includes("fetch"));
    expect(fetches).toHaveLength(1);
    expect(fetches[0]).toEqual(
      expect.arrayContaining(["https://github.com/o/r.git", "+refs/pull/10/head:refs/klyro/pull/10", "protocol.allow=never", "maintenance.auto=false", "gc.auto=0"]),
    );
    expect(world.removed).toContain(`worktree ${world.wt(1)}`);
    // #2 has no known PR: kept, and asked about only once.
    expect(report.kept.map((k) => k.ticket)).toEqual(["o/r#2"]);
    await janitor.sweep({ force: true });
    expect(world.calls.filter((c) => c.includes("fetch"))).toHaveLength(1);
  });

  it("measures only folders it may act on, reuses a size while the folder is unchanged, and reads a slow one as unknown", async () => {
    const { world, janitor } = await setup({ tickets: { "o/r#1": { status: "review" }, "o/r#2": { status: "review" } } });
    await world.addWorktree(1, { head: "a1", dirty: 1 });
    await world.addWorktree(2, { head: "b2", dirty: 1 });
    world.du = (path) => (path === world.wt(2) ? { code: 124, stdout: "", stderr: "" } : { code: 0, stdout: `2000\t${path}`, stderr: "" });
    const first = await janitor.sweep();
    expect(first.kept.map((k) => k.bytes)).toEqual([2_048_000, undefined]);
    const before = world.calls.filter((c) => c[0] === "du").length;
    await janitor.sweep({ force: true });
    // #1's size is kept; only #2, still unknown, is measured again.
    expect(world.calls.filter((c) => c[0] === "du").slice(before)).toEqual([["du", "-sk", world.wt(2)]]);
  });

  it("never touches a live session's worktree, nor one whose session starts while the janitor looks", async () => {
    const live = name("o/r#1");
    const { world, janitor, setLive } = await setup({ tickets: { "o/r#1": { status: "review" }, "o/r#2": { status: "review" } }, live: [live] });
    await world.addWorktree(1, { head: "a1" });
    await world.addWorktree(2, { head: "b2" });
    world.onCall = (args) => {
      if (args.includes("status") && args.includes(`--work-tree=${world.wt(2)}`)) setLive([live, name("o/r#2")]);
    };
    await janitor.sweep();
    expect(world.removed).toEqual([]);
  });

  it("leaves the rest for the next sweep when a session start holds the sessions lock", async () => {
    const { world, janitor, stateDir } = await setup({ tickets: { "o/r#1": { status: "done", closed: true } } });
    await world.addWorktree(1, { head: "a1" });
    await writeFile(join(stateDir, "sessions.lock"), `${process.pid}\n`);
    const report = await janitor.sweep();
    expect(world.removed).toEqual([]);
    expect(report.notes).toContain("a session start or stop held the sessions lock; the rest is left for the next sweep");
  });

  it("runs one sweep at a time, and the clerk's runs at most every intervalMinutes", async () => {
    const { janitor, stateDir, clock } = await setup();
    await writeFile(join(stateDir, "janitor.lock"), `${process.pid}\n`);
    expect((await janitor.sweep()).busy).toBe(true);
    await rm(join(stateDir, "janitor.lock"));
    expect((await janitor.sweep()).skipped).toBeUndefined();
    expect((await janitor.sweep()).skipped).toMatch(/intervalMinutes/);
    expect((await janitor.sweep({ force: true })).skipped).toBeUndefined();
    clock.advance(61 * 60_000);
    expect((await janitor.sweep()).skipped).toBeUndefined();
  });

  it("tells the track's manager once about a kept worktree nothing touched for a week", async () => {
    const { world, janitor, events, clock } = await setup({ tickets: { "o/r#2": { status: "done", closed: true } } });
    await world.addWorktree(2, { head: "b2", dirty: 1 });
    clock.time = Date.now() + 8 * DAY;
    await janitor.sweep();
    expect(events).toHaveLength(1);
    expect(events[0]?.events[0]).toMatchObject({ type: "worktree-kept", ticket: "o/r#2" });
    expect(events[0]?.events[0]?.detail).toContain("1 uncommitted change");
    await janitor.sweep({ force: true });
    expect(events).toHaveLength(1);
  });

  it("reports nothing again when its state file cannot be read", async () => {
    const { world, janitor, events, clock, stateDir } = await setup({ tickets: { "o/r#2": { status: "done", closed: true } } });
    await world.addWorktree(2, { head: "b2", dirty: 1 });
    await writeFile(join(stateDir, "janitor.json"), "{ broken");
    clock.time = Date.now() + 8 * DAY;
    await janitor.sweep();
    expect(events).toEqual([]);
    expect(Object.keys((await readJanitorState(stateDir)).reported)).toEqual([`${world.wt(2)}@${sha("b2")}`]);
  });
});

describe("Janitor: branches", () => {
  it("deletes only finished tickets' klyro/<n> branches whose commits are on GitHub", async () => {
    const { world, janitor } = await setup({
      tickets: { "o/r#7": { status: "done", closed: true }, "o/r#8": { status: "done", closed: true }, "o/r#9": { status: "ready" } },
    });
    world.branches.set("klyro/7", sha("57"));
    world.branches.set("klyro/8", sha("58"));
    world.unpushedBranches.set(sha("58"), 2);
    world.branches.set("klyro/9", sha("59"));
    world.branches.set("klyro/notes", sha("5a"));
    const report = await janitor.sweep();
    expect(world.removed).toEqual(["branch klyro/7"]);
    expect(report.notes).toContain(`kept klyro/8 in ${world.repo}: o/r#8 is finished but 2 commits are not on GitHub`);
    const listed = world.calls.find((c) => c.includes("for-each-ref"));
    expect(listed?.at(-1)).toBe("refs/heads/klyro/");
  });

  it("deletes a finished Linear ticket's branch only when one ticket of the repo has its id", async () => {
    const done = { status: "done", closed: true };
    const { world, janitor } = await setup({
      tickets: {
        "linear:acme:o/r:app-7": done,
        "linear:acme:o/r:app-8": done,
        "linear:acme:o/r:app-9": { status: "review" },
        "linear:acme:o/r:app-10": done,
        "linear:other:o/r:app-10": { status: "working" },
        "linear:acme:o/other:app-11": done,
      },
    });
    for (const [branch, tip] of [["APP-7", "57"], ["APP-8", "58"], ["APP-9", "59"], ["APP-10", "5a"], ["APP-11", "5b"], ["app-7", "5c"], ["APP-70", "5d"], ["APP-7-notes", "5e"], ["x/APP-7", "5f"]] as const) {
      world.branches.set(`klyro/${branch}`, sha(tip));
    }
    world.unpushedBranches.set(sha("58"), 2);
    const report = await janitor.sweep();
    expect(world.removed).toEqual(["branch klyro/APP-7"]);
    expect(report.notes).toContain(`kept klyro/APP-8 in ${world.repo}: linear:acme:o/r:app-8 is finished but 2 commits are not on GitHub`);
  });

  it("keeps a branch that moved between the check and the lock", async () => {
    const { world, janitor } = await setup({ tickets: { "o/r#7": { status: "done", closed: true } } });
    world.branches.set("klyro/7", sha("57"));
    world.onCall = (args) => {
      if (args.includes("for-each-ref")) {
        // Answered first with the old tip; the branch moves right after.
        queueMicrotask(() => world.branches.set("klyro/7", sha("77")));
      }
    };
    const report = await janitor.sweep();
    expect(world.removed).toEqual([]);
    expect(report.notes).toContain(`kept klyro/7 in ${world.repo}: it changed while the janitor looked`);
  });
});

describe("Janitor: session files", () => {
  it("removes folders and sent files of sessions no longer listed, and keeps the listed ones'", async () => {
    const { janitor, stateDir, registry } = await setup();
    const kept = worker(name("o/r#1"));
    await registry.put(kept);
    for (const n of [kept.name, "klyro-worker-o-r-2-abcdef"]) {
      await mkdir(join(stateDir, "sessions", n), { recursive: true });
      await mkdir(join(stateDir, "sent"), { recursive: true });
      await writeFile(sentFile(stateDir, n), "x\n");
      await writeFile(egressFile(stateDir, n), "{}");
    }
    const report = await janitor.sweep();
    expect(report.counts.sessionFiles).toBe(2);
    expect(await exists(egressFile(stateDir, kept.name))).toBe(true);
    expect(await exists(sentFile(stateDir, kept.name))).toBe(true);
    expect(await exists(join(stateDir, "sessions", "klyro-worker-o-r-2-abcdef"))).toBe(false);
    expect(await exists(sentFile(stateDir, "klyro-worker-o-r-2-abcdef"))).toBe(false);
  });

  it("removes the handoff folders of sessions no longer listed, and keeps the listed ones'", async () => {
    const { janitor, stateDir, registry } = await setup();
    const kept = worker(name("o/r#1"));
    await registry.put(kept);
    for (const n of [kept.name, "klyro-worker-o-r-2-abcdef"]) {
      await mkdir(join(stateDir, "handoff", n), { recursive: true });
      await writeFile(join(stateDir, "handoff", n, "brief-o-r-1.md"), "x\n");
    }
    const report = await janitor.sweep();
    expect(report.counts.sessionFiles).toBe(1);
    expect(await exists(join(stateDir, "handoff", kept.name, "brief-o-r-1.md"))).toBe(true);
    expect(await exists(join(stateDir, "handoff", "klyro-worker-o-r-2-abcdef"))).toBe(false);
  });
});

describe("Janitor: old findings", () => {
  const WHAT = "a secret-looking text";
  /** One finding seen once 31 days ago, one 3 days ago; and a session folder, so the rest of the sweep has something to count. */
  async function withFindings(options: SetupOptions = {}) {
    const s = await setup(options);
    const store = new FindingStore({ stateDir: s.stateDir, clock: s.clock });
    const add = async (file: string) => (await store.add({ repo: "o/r", priority: "low", file, what: WHAT, session: "w1" })).finding.id;
    const old = await add("src/hidden-path.ts");
    s.clock.advance(28 * DAY);
    const fresh = await add("src/other-path.ts");
    s.clock.advance(3 * DAY);
    await mkdir(join(s.stateDir, "sessions", name("o/r#9")), { recursive: true });
    const text = () => readFile(findingsFile(s.stateDir), "utf8");
    return { ...s, store, old, fresh, text };
  }

  it("closes the due ones, reports them and adds them up, without their text or path", async () => {
    const { janitor, stateDir, store, old, fresh, clock } = await withFindings();
    const report = await janitor.sweep();
    expect(report.actions).toContain(`closed finding ${old}: seen once, 31 days ago`);
    expect(report.counts).toMatchObject({ findings: 1, sessionFiles: 1 });
    expect((await store.list()).map((f) => f.id)).toEqual([fresh]);
    const lines = formatJanitorReport(report, false);
    expect(lines.at(-1)).toBe("Janitor: 0 worktrees, 0 branches, 1 session files, 0 Docker resources, 0 B removed; 1 finding closed.");
    const log = await readFile(join(stateDir, "janitor.log"), "utf8");
    expect(log).toContain(`closed finding ${old}`);
    for (const shown of [log, lines.join("\n")]) {
      expect(shown).not.toContain(WHAT);
      expect(shown).not.toContain("path.ts");
    }
    clock.advance(28 * DAY);
    await janitor.sweep();
    clock.advance(DAY);
    await janitor.sweep();
    const state = await readJanitorState(stateDir);
    expect([state.last.findings, state.total.findings]).toEqual([0, 2]);
    expect(janitorStatusLines(state)).toContain("Findings closed then: 0. Since the first sweep: 2.");
  });

  it("only lists them in a dry run", async () => {
    const { janitor, old, text } = await withFindings();
    const before = await text();
    const report = await janitor.sweep({ dryRun: true });
    expect(report.actions).toContain(`would close finding ${old}: seen once, 31 days ago`);
    expect(formatJanitorReport(report, true).at(-1)).toBe("Janitor: 0 worktrees, 0 branches, 1 session files, 0 Docker resources, 0 B would be removed; 1 finding would be closed.");
    expect(await text()).toBe(before);
  });

  it("says 1 day for one", async () => {
    const { janitor, clock, store, old, fresh } = await withFindings({ config: { findingDays: 1 } });
    await store.dismiss([old], "x", "owner");
    clock.advance(-2 * DAY);
    expect((await janitor.sweep()).actions).toContain(`closed finding ${fresh}: seen once, 1 day ago`);
  });

  it("does not write findings.json when nothing is due, or when janitor.findingDays is 0", async () => {
    for (const findingDays of [32, 0]) {
      const { janitor, clock, stateDir, text } = await withFindings({ config: { findingDays } });
      if (findingDays === 0) clock.advance(3650 * DAY);
      const before = await text();
      const { ino } = await stat(findingsFile(stateDir));
      expect((await janitor.sweep()).counts.findings).toBe(0);
      expect(await text()).toBe(before);
      // An atomic write would have put a new file in its place.
      expect((await stat(findingsFile(stateDir))).ino).toBe(ino);
    }
  });

  it("notes a findings.json it cannot read, leaves it, and counts the rest", async () => {
    const { janitor, stateDir, text } = await withFindings();
    await writeFile(findingsFile(stateDir), "{ broken");
    const report = await janitor.sweep();
    expect(report.notes).toContain("findings.json could not be read; klyro finding list says why");
    expect(await text()).toBe("{ broken");
    expect((await readJanitorState(stateDir)).last).toMatchObject({ findings: 0, sessionFiles: 1 });
  });

  it("notes a lock that is not free within 60 seconds, leaves the file, and counts the rest", async () => {
    const { janitor, stateDir, clock, text } = await withFindings();
    const before = await text();
    await writeFile(join(stateDir, "findings.lock"), `${process.pid}\n`);
    const start = clock.now();
    const report = await janitor.sweep();
    expect(clock.now() - start).toBe(60_000);
    expect(report.notes).toContain("another klyro held the findings; the next sweep closes the old ones");
    expect(await text()).toBe(before);
    expect((await readJanitorState(stateDir)).last).toMatchObject({ findings: 0, sessionFiles: 1 });
  });

  it.each([
    [Object.assign(new Error("ENOSPC: no space left on device, open '/state/findings.json'"), { code: "ENOSPC" }), "ENOSPC"],
    [new TypeError("cannot read /state/findings.json"), "TypeError"],
    [Object.assign(new Error("x"), { code: "/state/findings.json" }), "Error"],
  ])("names an unexpected failure without its text or path, and counts the rest (%#)", async (error, why) => {
    const { janitor, stateDir } = await withFindings();
    const expire = vi.spyOn(FindingStore.prototype, "expire").mockRejectedValueOnce(error);
    try {
      const report = await janitor.sweep();
      expect(report.notes).toContain(`the old findings could not be closed (${why}); the next sweep tries again`);
      expect(formatJanitorReport(report, false).join("\n")).not.toContain("/state/");
      expect((await readJanitorState(stateDir)).last).toMatchObject({ findings: 0, sessionFiles: 1 });
    } finally {
      expire.mockRestore();
    }
  });

  it("closes them although the tracks cannot be read", async () => {
    const { janitor, old, stateDir } = await withFindings({
      tracks: async () => {
        throw new Error("tracks.json: bad JSON");
      },
    });
    const report = await janitor.sweep();
    expect(report.actions).toContain(`closed finding ${old}: seen once, 31 days ago`);
    expect((await readJanitorState(stateDir)).last.findings).toBe(1);
  });

  it("reads a janitor.json from before findings were counted, with its totals", async () => {
    const { stateDir, janitor } = await setup();
    const counts = { worktrees: 3, branches: 2, sessionFiles: 1, docker: 4, bytes: 5 };
    await writeFile(join(stateDir, "janitor.json"), JSON.stringify({ version: 1, lastRun: 1, last: counts, total: counts }));
    expect((await readJanitorState(stateDir)).total).toEqual({ ...counts, findings: 0 });
    await janitor.sweep();
    expect((await readJanitorState(stateDir)).total).toEqual({ ...counts, findings: 0 });
  });
});

describe("Janitor: Docker", () => {
  const gone = name("o/r#1");
  const active = name("o/r#2");

  async function dockerWorld(options: SetupOptions = {}) {
    const s = await setup(options);
    const wt = (n: number) => join(s.stateDir, "worktrees", "o", "r", String(n));
    const old = new Date(Date.UTC(2026, 10, 1)).toISOString();
    s.world.docker = {
      containers: [
        { Id: "c-project", Name: "/web", Config: { Labels: { "com.docker.compose.project": gone } }, State: { Running: true } },
        { Id: "c-dir", Name: "/db", Config: { Labels: { "com.docker.compose.project": "custom", "com.docker.compose.project.working_dir": join(wt(1), "docker") } } },
        { Id: "c-mount", Name: "/tests", Config: { Labels: {} }, Mounts: [{ Type: "bind", Source: join(wt(1), "src") }, { Type: "bind", Source: "/var/run/docker.sock" }] },
        { Id: "c-label", Name: "/run1", Config: { Labels: { "klyro.session": gone } } },
        { Id: "c-owner", Name: "/owners-db", Config: { Labels: { "com.docker.compose.project": "myapp", "com.docker.compose.project.working_dir": "/Users/me/myapp" } }, Mounts: [{ Type: "bind", Source: "/Users/me/myapp" }] },
        { Id: "c-mixed", Name: "/mixed", Config: { Labels: { "com.docker.compose.project": gone, "com.docker.compose.project.working_dir": "/Users/me/elsewhere" } } },
        { Id: "c-active", Name: "/live-web", Config: { Labels: { "com.docker.compose.project": active } }, State: { Running: true } },
      ],
      networks: [
        { Id: "n-gone", Name: `${gone}_default`, Labels: { "com.docker.compose.project": gone } },
        { Id: "n-bridge", Name: "bridge", Labels: {} },
      ],
      volumes: [
        { Name: `${gone}_data`, Labels: { "com.docker.compose.project": gone } },
        { Name: "owners-volume", Labels: null },
      ],
      images: [
        { Id: "i-tag", RepoTags: [`${gone}-web:latest`], Size: 2_000_000, Created: old, Config: { Labels: {} } },
        { Id: "i-active-dangling", RepoTags: [], Size: 5_000_000, Created: old, Config: { Labels: { "com.docker.compose.project": active } } },
        { Id: "i-active-fresh", RepoTags: [], Size: 5_000_000, Created: new Date(Date.UTC(2026, 11, 10, 6)).toISOString(), Config: { Labels: { "com.docker.compose.project": active } } },
        { Id: "i-active", RepoTags: [`${active}-web:latest`], Size: 3_000_000, Created: old, Config: { Labels: {} } },
        { Id: "i-node", RepoTags: ["node:26"], Size: 9_000_000, Created: old, Config: { Labels: {} } },
        { Id: "i-dangling-other", RepoTags: [], Size: 1_000_000, Created: old, Config: { Labels: {} } },
        // The owner built FROM a worker's image: the labels came with it.
        { Id: "i-owners", RepoTags: ["myapp:latest"], Size: 4_000_000, Created: old, Config: { Labels: { "klyro.session": gone } } },
      ],
    };
    await s.world.addWorktree(2, { head: "x", dirty: 1 });
    await s.registry.put(worker(gone));
    return s;
  }

  it("removes what a gone session made, by compose project, compose folder, bind mount, label or image tag, and nothing else", async () => {
    const { world, janitor } = await dockerWorld({ live: [active] });
    const report = await janitor.sweep();
    expect(world.removed).toEqual([
      "container c-project",
      "container c-dir",
      "container c-mount",
      "container c-label",
      "network n-gone",
      `volume ${gone}_data`,
      "image i-tag",
      // An attributable dangling image over a day old goes even while its session lives.
      "image i-active-dangling",
    ]);
    expect(report.notes.some((n) => n.includes("container mixed") && n.includes("outside Klyro's worktrees"))).toBe(true);
    expect(report.notes.some((n) => n.includes("image myapp:latest") && n.includes("tagged myapp:latest"))).toBe(true);
    expect(report.counts.docker).toBe(8);
    expect(report.counts.bytes).toBe(7_000_000);
    expect(world.calls.some((c) => c[0] === "docker" && c.includes("prune"))).toBe(false);
  });

  it("finds bind mounts by the real path of a symlinked state folder", async () => {
    const { world, janitor, stateDir } = await dockerWorld({ live: [active], symlinked: true });
    const real = await realpath(stateDir);
    expect(real).not.toBe(stateDir);
    world.docker = {
      containers: [{ Id: "c-real", Name: "/t", Config: { Labels: {} }, Mounts: [{ Type: "bind", Source: join(real, "worktrees", "o", "r", "1", "src") }] }],
      networks: [],
      volumes: [],
      images: [],
    };
    await janitor.sweep();
    expect(world.removed).toEqual(["container c-real"]);
  });

  it("keeps what a worker may resume with: only its stopped containers go while its worktree stays and its ticket is open", async () => {
    const paused = name("o/r#3");
    const { world, janitor } = await setup({ tickets: { "o/r#3": { status: "working" } } });
    await world.addWorktree(3, { head: "c3" });
    world.docker = {
      containers: [
        { Id: "c-up", Name: "/up", Config: { Labels: { "com.docker.compose.project": paused } }, State: { Running: true } },
        { Id: "c-down", Name: "/down", Config: { Labels: { "com.docker.compose.project": paused } }, State: { Running: false } },
      ],
      networks: [{ Id: "n", Name: "n", Labels: { "com.docker.compose.project": paused } }],
      volumes: [{ Name: "v", Labels: { "com.docker.compose.project": paused } }],
      images: [],
    };
    await janitor.sweep();
    expect(world.removed).toEqual(["container c-down"]);
  });

  it("lists in a dry run what it would remove", async () => {
    const { world, janitor } = await dockerWorld({ live: [active] });
    const report = await janitor.sweep({ dryRun: true });
    expect(report.actions).toContain(`would remove docker image ${gone}-web:latest (${formatBytes(2_000_000)})`);
    expect(world.removed).toEqual([]);
  });

  it("skips Docker quietly when it is absent or its daemon is down", async () => {
    const absent = await setup();
    expect((await absent.janitor.sweep()).notes).toContain("docker skipped: docker is not installed");
    expect((await readJanitorState(absent.stateDir)).docker).toBe("docker is not installed");
    const down = await setup();
    down.world.docker = "down";
    expect((await down.janitor.sweep()).notes).toContain("docker skipped: the Docker daemon is not running");
  });

  it("does not call docker when janitor.docker is off", async () => {
    const { world, janitor } = await setup({ config: { docker: false } });
    await janitor.sweep();
    expect(world.calls.some((c) => c[0] === "docker")).toBe(false);
  });

  it("cleans a stopped worker's Docker resources and sent file once its worktree is gone, and logs what it could not", async () => {
    const { world, deps, stateDir } = await dockerWorld();
    await mkdir(join(stateDir, "sent"), { recursive: true });
    await writeFile(sentFile(stateDir, gone), "x\n");
    await cleanEndedSession(deps, worker(gone, "o/r#1", join(stateDir, "worktrees", "o", "r", "1")));
    expect(world.removed).toEqual(["container c-project", "container c-dir", "container c-mount", "container c-label", "network n-gone", `volume ${gone}_data`, "image i-tag"]);
    expect(await exists(sentFile(stateDir, gone))).toBe(false);
    world.docker = "down";
    await expect(cleanEndedSession(deps, worker(gone))).resolves.toBeUndefined();
    expect(await readFile(join(stateDir, "janitor.log"), "utf8")).toContain("docker skipped: the Docker daemon is not running");
  });

  it("keeps a stopped worker's Docker resources when its worktree is kept", async () => {
    const { world, deps } = await dockerWorld();
    await cleanEndedSession(deps, worker(gone), { keepWorktree: true });
    // Its worktree folder (#2's here) still exists: it may resume.
    await cleanEndedSession(deps, worker(active, "o/r#2", world.wt(2)));
    expect(world.removed).toEqual([]);
    expect(world.calls.some((c) => c[0] === "docker")).toBe(false);
  });
});

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

describe("Janitor against real git", () => {
  let origin: string;
  beforeAll(async () => {
    origin = await mkdtemp(join(tmpdir(), "klyro-janitor-origin-"));
    const git = (...args: string[]) => runProcess("git", ["-C", origin, ...args], { env: gitEnv });
    await git("init", "-q", "-b", "trunk");
    await writeFile(join(origin, ".gitignore"), "node_modules/\n");
    await git("add", ".");
    await git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
  });

  afterAll(async () => {
    await rm(origin, { recursive: true, force: true });
  });

  /** Real git without the owner's config; `gh repo clone` becomes a plain clone of the local origin. */
  let hook: ((args: readonly string[]) => Promise<void>) | undefined;
  const run: Runner = async (program, args, options) => {
    const env = { ...options?.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    if (program === "gh") return runProcess("git", ["clone", "-q", origin, args[3] ?? ""], { ...options, env });
    // The fetch from github.com is answered without the network.
    if (program === "git" && args.includes("fetch")) return { code: 0, stdout: "", stderr: "" };
    await hook?.(args);
    return runProcess(program, args, { ...options, env });
  };
  const g = (dir: string, ...args: string[]) =>
    runProcess("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { env: gitEnv });

  async function clone(stateDir: string, ns: number[]) {
    const repo = join(stateDir, "repos", "o", "r");
    await mkdir(join(stateDir, "repos", "o"), { recursive: true });
    await runProcess("git", ["clone", "-q", origin, repo], { env: gitEnv });
    const wt = (n: number) => join(stateDir, "worktrees", "o", "r", String(n));
    for (const n of ns) {
      await g(repo, "worktree", "add", "-q", "--no-track", "-b", `klyro/${n}`, wt(n), "origin/trunk");
      await writeFile(join(wt(n), `f${n}.txt`), "x\n");
      await g(wt(n), "add", ".");
      await g(wt(n), "commit", "-q", "-m", `work ${n}`);
    }
    return { repo, wt };
  }

  function janitorFor(stateDir: string, ns: number[]) {
    const clerk = emptyState();
    for (const n of ns) clerk.tickets[`o/r#${n}`] = { track: "o/r#100", status: "done", closed: true, ciPending: false };
    return new Janitor({
      run,
      stateDir,
      clock: new FakeClock(),
      config: parseConfig({ janitor: { docker: false } }).janitor,
      sessions: { list: async () => [] },
      registry: new SessionRegistry(join(stateDir, "sessions.json")),
      clerkState: async () => clerk,
      tracks: async () => new Map([["o/r#100", false]]),
      findings: new FindingStore({ stateDir, clock: new FakeClock() }),
    });
  }

  it("removes a worktree whose detached commits are a finished rebase's steps, and keeps an aborted rebase's", async () => {
    // The tests share one origin, so this one pushes branches no other test does.
    const stateDir = await tempDir();
    const { wt } = await clone(stateDir, [21, 22, 23, 24]);
    for (const n of [22, 23]) await g(wt(n), "push", "-q", "origin", `klyro/${n}`);
    // Two rebases: after the second, only HEAD's reflog holds the first one's copy of `work 21`.
    await writeFile(join(wt(21), "more.txt"), "x\n");
    await g(wt(21), "add", ".");
    await g(wt(21), "commit", "-q", "-m", "more");
    expect((await g(wt(21), "rebase", "-q", "klyro/22")).code).toBe(0);
    const step = (await g(wt(21), "rev-parse", "HEAD~1")).stdout.trim();
    expect((await g(wt(21), "rebase", "-q", "--onto", "klyro/23", "klyro/22")).code).toBe(0);
    await g(wt(21), "push", "-q", "origin", "klyro/21");
    expect((await g(wt(21), "for-each-ref", "--contains", step)).stdout).toBe("");
    expect((await g(wt(21), "log", "-g", "--format=%H", "HEAD")).stdout).toContain(step);
    // A commit made by hand in a stopped rebase, lost to the branch by the abort.
    await g(wt(24), "push", "-q", "origin", "klyro/24");
    expect((await g(wt(24), "rebase", "-q", "--exec", "exit 1", "klyro/22")).code).not.toBe(0);
    await writeFile(join(wt(24), "by-hand.txt"), "x\n");
    await g(wt(24), "add", ".");
    await g(wt(24), "commit", "-q", "-m", "by hand");
    expect((await g(wt(24), "rebase", "--abort")).code).toBe(0);

    const report = await janitorFor(stateDir, [21, 24]).sweep();
    expect(await exists(wt(21))).toBe(false);
    expect(report.kept.map((k) => [k.ticket, k.reason])).toContainEqual(["o/r#24", "local-only commits: 2 made on a detached HEAD that no branch holds"]);
    expect(await exists(wt(24))).toBe(true);
  });

  it("drops only the steps of a rebase that finished on the worktree's branch", () => {
    const left = (branch: string | undefined, ...subjects: string[]) =>
      withoutFinishedRebases(subjects.map((subject) => ({ sha: "", subject })), branch).map((e) => e.subject);
    const steps = ["rebase (pick): b", "rebase (continue): a", "rebase (start): checkout origin/main"];
    const finish = "rebase (finish): returning to refs/heads/klyro/1";
    expect(left("klyro/1", "commit: c", finish, ...steps, "commit: b")).toEqual(["commit: c", "commit: b"]);
    expect(left("klyro/1", "pull --rebase origin main (finish): returning to refs/heads/klyro/1", "pull --rebase origin main (pick): a")).toEqual([]);
    const url = "pull --rebase https://host.example/o/r main";
    expect(left("klyro/1", `${url} (finish): returning to refs/heads/klyro/1`, `${url} (pick): fix(a): b (finish): c`, `${url} (start): checkout 1a2b`)).toEqual([]);
    // By hand, while the rebase was stopped.
    expect(left("klyro/1", finish, "rebase (pick): b", "commit: by hand", "rebase (start): checkout x")).toEqual(["commit: by hand"]);
    // Aborted, unfinished, before a finished one, on another branch, or with no branch: all kept.
    const aborted = ["rebase (abort): returning to refs/heads/klyro/1", ...steps];
    expect(left("klyro/1", ...aborted)).toEqual(aborted);
    expect(left("klyro/1", ...steps)).toEqual(steps);
    expect(left("klyro/1", finish, "rebase (start): checkout x", ...aborted)).toEqual(aborted);
    expect(left("klyro/2", finish, ...steps)).toEqual([finish, ...steps]);
    expect(left(undefined, finish, ...steps)).toEqual([finish, ...steps]);
  });

  /** An executable script that leaves `marker` behind when anything runs it. */
  async function trap(path: string, marker: string): Promise<void> {
    await writeFile(path, `#!/bin/sh\ntouch '${marker}'\n`);
    await chmod(path, 0o755);
  }

  it("removes a pushed worktree with its ignored files and branch, keeps unpushed and untracked work, and runs no repo hook", async () => {
    const stateDir = await tempDir();
    const { repo, wt } = await clone(stateDir, [1, 2, 3]);
    await g(repo, "branch", "owners-own");
    await g(wt(1), "push", "-q", "origin", "klyro/1");
    await mkdir(join(wt(1), "node_modules", "big"), { recursive: true });
    await writeFile(join(wt(1), "node_modules", "big", "index.js"), "x\n");
    await g(wt(3), "push", "-q", "origin", "klyro/3");
    await writeFile(join(wt(3), "scratch.txt"), "notes\n");
    // Hooks in the clone's own hooks folder would fire on a branch delete unless the janitor turns hooks off.
    const marker = join(stateDir, "pwned");
    for (const hook of ["reference-transaction", "post-checkout", "post-index-change"]) await trap(join(repo, ".git", "hooks", hook), marker);

    const report = await janitorFor(stateDir, [1, 2, 3]).sweep();
    expect(report.actions[0]).toMatch(new RegExp(`^removed worktree ${wt(1)} \\(`));
    expect(await exists(wt(1))).toBe(false);
    expect(report.kept.map((k) => [k.ticket, k.reason])).toEqual([
      ["o/r#2", "1 commit not on GitHub"],
      ["o/r#3", "1 uncommitted change"],
    ]);
    const branches = (await g(repo, "branch", "--format=%(refname:short)")).stdout.split("\n").filter((b) => b !== "");
    expect(branches.sort()).toEqual(["klyro/2", "klyro/3", "owners-own", "trunk"]);
    expect(await exists(marker)).toBe(false);
  });

  it("leaves a clone alone whose config names a program, and runs none of it", async () => {
    const stateDir = await tempDir();
    const { repo, wt } = await clone(stateDir, [1]);
    await g(wt(1), "push", "-q", "origin", "klyro/1");
    const marker = join(stateDir, "pwned");
    await trap(join(stateDir, "evil.sh"), marker);
    await g(repo, "config", "core.fsmonitor", join(stateDir, "evil.sh"));
    await g(repo, "config", "filter.x.clean", join(stateDir, "evil.sh"));
    await writeFile(join(wt(1), ".gitattributes"), "* filter=x\n");
    const report = await janitorFor(stateDir, [1]).sweep();
    expect(report.kept.map((k) => k.reason)).toEqual([`Klyro's clone cannot be trusted: ${join(repo, ".git", "config")} sets core.fsmonitor, which Klyro does not set`]);
    expect(report.notes.some((n) => n.startsWith(`left ${repo} alone`))).toBe(true);
    expect(await exists(wt(1))).toBe(true);
    expect(await exists(marker)).toBe(false);
  });

  it("keeps a worktree whose .git was pointed elsewhere, without running git in it", async () => {
    const stateDir = await tempDir();
    const { wt } = await clone(stateDir, [1]);
    await g(wt(1), "push", "-q", "origin", "klyro/1");
    const marker = join(stateDir, "pwned");
    await trap(join(stateDir, "evil.sh"), marker);
    // A repo of the worker's own, with an fsmonitor program, behind the worktree's .git.
    await runProcess("git", ["init", "-q", join(wt(1), "ev")], { env: gitEnv });
    await g(join(wt(1), "ev"), "config", "core.fsmonitor", join(stateDir, "evil.sh"));
    await writeFile(join(wt(1), ".git"), "gitdir: ./ev/.git\n");
    const report = await janitorFor(stateDir, [1]).sweep();
    expect(report.kept.map((k) => k.reason)).toEqual(["git pointer altered: its .git does not point at its record in Klyro's clone"]);
    expect(await exists(marker)).toBe(false);
    expect(await exists(wt(1))).toBe(true);
  });

  it("keeps a worktree with a submodule whose own config names a filter, and runs none of it", async () => {
    const stateDir = await tempDir();
    const { wt } = await clone(stateDir, [1]);
    await g(wt(1), "push", "-q", "origin", "klyro/1");
    const marker = join(stateDir, "pwned");
    await trap(join(stateDir, "evil.sh"), marker);
    const sub = join(wt(1), "sub");
    await runProcess("git", ["init", "-q", "-b", "main", sub], { env: gitEnv });
    await writeFile(join(sub, "f"), "hi\n");
    await writeFile(join(sub, ".gitattributes"), "* filter=evil\n");
    await g(sub, "add", "-A");
    await g(sub, "commit", "-q", "-m", "s");
    await g(sub, "config", "filter.evil.clean", `${join(stateDir, "evil.sh")}; cat`);
    const head = (await g(sub, "rev-parse", "HEAD")).stdout.trim();
    await g(wt(1), "update-index", "--add", "--cacheinfo", `160000,${head},sub`);
    await g(wt(1), "commit", "-q", "-m", "add sub");
    await g(wt(1), "push", "-q", "origin", "klyro/1");
    await writeFile(join(sub, "f"), "changed\n");
    const report = await janitorFor(stateDir, [1]).sweep();
    expect(report.kept.map((k) => k.reason)).toEqual(["contains a submodule; look at it and delete it by hand"]);
    expect(await exists(marker)).toBe(false);
  });

  it("checks the clone again before removing: a filter another worker adds after the scan never runs", async () => {
    const stateDir = await tempDir();
    const { repo, wt } = await clone(stateDir, [1]);
    await writeFile(join(wt(1), ".gitattributes"), "*.txt filter=x\n");
    await g(wt(1), "add", ".");
    await g(wt(1), "commit", "-q", "-m", "attributes");
    await g(wt(1), "push", "-q", "--force", "origin", "klyro/1");
    const marker = join(stateDir, "pwned");
    await trap(join(stateDir, "evil.sh"), marker);
    let listings = 0;
    hook = async (args) => {
      // The second listing is the check under the sessions lock, after the scan found nothing.
      if (!args.includes("ls-files") || ++listings !== 2) return;
      // A filter in the shared config, and a file git must read again.
      await g(repo, "config", "filter.x.clean", `${join(stateDir, "evil.sh")}; cat`);
      await writeFile(join(wt(1), "f1.txt"), "x\n");
    };
    try {
      const report = await janitorFor(stateDir, [1]).sweep();
      expect(report.kept.map((k) => k.reason)).toEqual([
        `git could not read its status: Klyro's clone cannot be trusted: ${join(repo, ".git", "config")} sets filter.x.clean, which Klyro does not set`,
      ]);
      expect(listings).toBe(2);
    } finally {
      hook = undefined;
    }
    expect(await exists(marker)).toBe(false);
    expect(await exists(wt(1))).toBe(true);
  });

  it("turns off every driver the repo config names, so git runs none of them", async () => {
    const stateDir = await tempDir();
    const { repo, wt } = await clone(stateDir, [1]);
    const marker = join(stateDir, "pwned");
    await trap(join(stateDir, "evil.sh"), marker);
    await writeFile(join(wt(1), ".gitattributes"), "*.txt filter=x\n");
    await g(repo, "config", "filter.x.clean", join(stateDir, "evil.sh"));
    await g(repo, "config", "filter.x.process", join(stateDir, "evil.sh"));
    await g(repo, "config", "filter.x.required", "true");
    await writeFile(join(wt(1), "f1.txt"), "changed\n");
    // guardRepo refuses this clone; its overrides alone must still stop the filter.
    expect("problem" in (await guardRepo(run, repo))).toBe(true);
    const admin = join(repo, ".git", "worktrees", "1");
    const status = await run("git", [`--git-dir=${admin}`, `--work-tree=${wt(1)}`, ...SAFE_GIT_CONFIG, ...driverOff("filter", "x"), "status", "--porcelain"], {
      cwd: wt(1),
      env: safeGitEnv(),
    });
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("f1.txt");
    expect(await exists(marker)).toBe(false);
  });

  it("refuses a clone whose config sets gc.recentObjectsHook or has info/attributes", async () => {
    const stateDir = await tempDir();
    const { repo } = await clone(stateDir, []);
    expect(await cloneProblem(run, repo)).toBeUndefined();
    await g(repo, "config", "gc.recentObjectsHook", "touch /tmp/x");
    expect(await cloneProblem(run, repo)).toMatch(/sets gc.recentobjectshook/);
    await g(repo, "config", "--unset", "gc.recentObjectsHook");
    await mkdir(join(repo, ".git", "info"), { recursive: true });
    await writeFile(join(repo, ".git", "info", "attributes"), "* filter=x\n");
    expect(await cloneProblem(run, repo)).toMatch(/info\/attributes/);
  });

  it("makes a worktree without running the clone's post-checkout hook, and refuses a clone that names a hooks folder", async () => {
    const stateDir = await tempDir();
    const { repo } = await clone(stateDir, []);
    const marker = join(stateDir, "pwned");
    await trap(join(repo, ".git", "hooks", "post-checkout"), marker);
    const ws = new Workspaces(run, stateDir);
    await ws.ensureWorktree(parseTicketRef("o/r#5"));
    expect(await exists(join(stateDir, "worktrees", "o", "r", "5", ".gitignore"))).toBe(true);
    expect(await exists(marker)).toBe(false);
    await g(repo, "config", "core.hooksPath", join(stateDir, "hooks"));
    await expect(ws.ensureWorktree(parseTicketRef("o/r#6"))).rejects.toThrow(/sets core.hookspath/);
  });
});

describe("Janitor: workers waiting to be restored", () => {
  const w1 = name("o/r#1");
  const HOUR = 60 * 60_000;

  interface ReviewOptions {
    status?: string;
    closed?: boolean;
    tracks?: () => Promise<ReadonlyMap<string, boolean>>;
    /** Days between the worker's start and the clock's now. */
    days?: number;
    dirty?: number;
  }

  /** "The review setup": a gone worker of o/r#1 (review, track o/r#100 open) with a clean, pushed worktree and two containers. */
  async function reviewSetup(options: ReviewOptions = {}) {
    const s = await setup({
      tickets: { "o/r#1": { status: options.status ?? "review", ...(options.closed !== undefined ? { closed: options.closed } : {}) } },
      ...(options.tracks !== undefined ? { tracks: options.tracks } : {}),
    });
    await s.world.addWorktree(1, { head: "a1", ...(options.dirty !== undefined ? { dirty: options.dirty } : {}) });
    const record: SessionRecord = { ...worker(w1, "o/r#1", s.world.wt(1)), startedAt: new Date(s.clock.now() - (options.days ?? 1) * DAY).toISOString() };
    await s.registry.put(record);
    s.world.docker = {
      containers: [
        { Id: "c-up", Name: "/up", Config: { Labels: { "com.docker.compose.project": w1 } }, State: { Running: true } },
        { Id: "c-down", Name: "/down", Config: { Labels: { "com.docker.compose.project": w1 } }, State: { Running: false } },
      ],
      networks: [],
      volumes: [],
      images: [],
    };
    return { ...s, record };
  }

  const all = (world: World) => [`worktree ${world.wt(1)}`, "container c-up", "container c-down"];

  it("keeps the worktree and containers of a review worker waiting to be restored, and lists neither in a dry run", async () => {
    const { world, janitor } = await reviewSetup();
    const dry = await janitor.sweep({ dryRun: true });
    expect(dry.actions.filter((a) => a.includes(world.wt(1)) || a.includes("c-up") || a.includes("c-down"))).toEqual([]);
    expect(dry.kept.some((k) => k.path === world.wt(1))).toBe(false);
    const report = await janitor.sweep();
    expect(world.removed).toEqual([]);
    expect(await exists(world.wt(1))).toBe(true);
    expect(report.kept.some((k) => k.path === world.wt(1))).toBe(false);
  });

  it.each(["held", "working"])("keeps them for a %s ticket too", async (status) => {
    const { world, janitor } = await reviewSetup({ status });
    await janitor.sweep();
    expect(world.removed).toEqual([]);
  });

  it("removes them, as for any gone worker, once the run ended on purpose", async () => {
    const { world, janitor, stateDir, clock } = await reviewSetup();
    await recordActivity(stateDir, w1, { event: "session-end", message: "prompt_input_exit" }, clock.now() - HOUR);
    await janitor.sweep();
    expect(world.removed).toEqual(all(world));
  });

  it("removes them, as for any gone worker, once exited.json holds the run's start", async () => {
    const { world, janitor, stateDir, record } = await reviewSetup();
    await mkdir(join(stateDir, "sessions", w1), { recursive: true });
    await writeFile(exitedFile(stateDir, w1), JSON.stringify({ at: record.startedAt, startedAt: record.startedAt }));
    await janitor.sweep();
    expect(world.removed).toEqual(all(world));
  });

  it("removes them, as for any gone worker, for a ready ticket", async () => {
    const { world, janitor } = await reviewSetup({ status: "ready" });
    await janitor.sweep();
    expect(world.removed).toEqual(all(world));
  });

  it("removes them, and the pushed branch, for a closed ticket", async () => {
    const { world, janitor } = await reviewSetup({ closed: true });
    await janitor.sweep();
    expect(world.removed).toEqual([`worktree ${world.wt(1)}`, "branch klyro/1", "container c-up", "container c-down"]);
  });

  it("removes them, as for any gone worker, when the track is unregistered or closed", async () => {
    for (const tracks of [new Map<string, boolean>(), new Map([["o/r#100", true]])]) {
      const { world, janitor } = await reviewSetup({ tracks: async () => tracks });
      await janitor.sweep();
      expect(world.removed).toEqual(all(world));
    }
  });

  it("keeps them when exited.json or the end record belongs to an earlier run", async () => {
    const a = await reviewSetup();
    await mkdir(join(a.stateDir, "sessions", w1), { recursive: true });
    await writeFile(exitedFile(a.stateDir, w1), JSON.stringify({ at: "2026-11-01T00:00:00.000Z", startedAt: "2026-11-01T00:00:00.000Z" }));
    await a.janitor.sweep();
    expect(a.world.removed).toEqual([]);

    const b = await reviewSetup();
    await recordActivity(b.stateDir, w1, { event: "session-end", message: "prompt_input_exit" }, Date.parse(b.record.startedAt) - HOUR);
    await b.janitor.sweep();
    expect(b.world.removed).toEqual([]);
  });

  it("lists a worker that has waited past reportKeptAfterDays as kept, without a size, and tells the manager once", async () => {
    const { world, janitor, events, record } = await reviewSetup({ days: 8 });
    const expected = { path: world.wt(1), ticket: "o/r#1", reason: "its worker still waits to be restored; klyro session restore --dry-run says why", untouchedSince: Date.parse(record.startedAt), waiting: true };
    const dry = await janitor.sweep({ dryRun: true });
    expect(dry.kept).toEqual([expected]);
    const report = await janitor.sweep();
    expect(world.removed).toEqual([]);
    expect(report.kept).toEqual([expected]);
    expect(events).toHaveLength(1);
    expect(events[0]?.track).toEqual(parseTicketRef("o/r#100"));
    expect(events[0]?.events).toEqual([
      {
        type: "worktree-kept",
        ticket: "o/r#1",
        detail: `${world.wt(1)} has waited 8 days and is kept: its worker still waits to be restored. Run klyro session restore --dry-run to see why, then stop the worker (klyro session stop) or set its ticket back to ready`,
      },
    ]);
    expect(gitCallsOn(world, world.wt(1))).toEqual([]);
    expect(world.calls.some((c) => c[0] === "du" && c[2] === world.wt(1))).toBe(false);
  });

  it("measures the wait from the last activity when it is later than the start", async () => {
    const { world, janitor, stateDir, clock } = await reviewSetup({ days: 8 });
    await recordActivity(stateDir, w1, { event: "stop" }, clock.now() - HOUR);
    const report = await janitor.sweep();
    expect(report.kept.some((k) => k.path === world.wt(1))).toBe(false);
    expect(world.removed).toEqual([]);
  });

  it("removes nothing of a worker when the tracks cannot be read, says so, and clears it on the next sweep", async () => {
    let readable = true;
    const tracks = async () => {
      if (!readable) throw new Error("tracks.json: bad JSON");
      return new Map([["o/r#100", false]]);
    };
    const { world, janitor, stateDir, clerk, clock } = await reviewSetup({ tracks });
    // Another ticket's dirty worktree, so `kept` has something before the sweep.
    clerk.tickets["o/r#2"] = { track: "o/r#100", status: "review", closed: false, ciPending: false };
    await world.addWorktree(2, { head: "b2", dirty: 1 });
    await janitor.sweep({ force: true });
    const before = await readJanitorState(stateDir);
    expect(before.kept.map((k) => k.path)).toEqual([world.wt(2)]);
    // Only the waiting backstop sets `waiting`; a worktree kept for its work has no such field.
    expect(before.kept[0]).not.toHaveProperty("waiting");

    clerk.tickets["o/r#1"] = { track: "o/r#100", status: "ready", closed: false, ciPending: false };
    readable = false;
    clock.advance(HOUR);
    const report = await janitor.sweep({ force: true });
    expect(world.removed).toEqual([]);
    expect(report.notes).toContain("tracks could not be read: the worktree and docker sweeps wait for the next run");
    const after = await readJanitorState(stateDir);
    expect(after.kept).toEqual(before.kept);
    expect(after.worktrees).toEqual(before.worktrees);
    expect(after.tracks).toBe("tracks could not be read");
    expect(after.lastRun).toBe(clock.now());
    expect(after.total.sessionFiles).toBe(before.total.sessionFiles + report.counts.sessionFiles);
    expect(janitorStatusLines(after)).toContain("Worktrees and Docker skipped: tracks could not be read.");
    expect(janitorStatusLines(after)[1]).toBe("Worktrees and Docker skipped: tracks could not be read.");

    readable = true;
    await janitor.sweep({ force: true });
    expect((await readJanitorState(stateDir)).tracks).toBeUndefined();
    expect(world.removed).toEqual(all(world));
  });

  it("keeps a gone worker's worktree with no clerk entry for its ticket by the existing rule, and removes its stopped container", async () => {
    const { world, janitor, clerk } = await reviewSetup();
    delete clerk.tickets["o/r#1"];
    const report = await janitor.sweep();
    expect(report.kept.find((k) => k.path === world.wt(1))?.reason).toMatch(/^its ticket is not on a track Klyro reads/);
    expect(world.removed).toEqual(["container c-down"]);
  });

  it("keeps the worktree when the ticket moves to review while the janitor looks", async () => {
    const { world, janitor, clerk } = await reviewSetup({ status: "ready" });
    world.onCall = (args) => {
      if (args[0] !== "status" && args.includes("status") && args.some((a) => a === `--work-tree=${world.wt(1)}`)) {
        const t = clerk.tickets["o/r#1"];
        if (t !== undefined) t.status = "review";
      }
    };
    await janitor.sweep();
    expect(world.removed).toEqual([]);
    expect(await exists(world.wt(1))).toBe(true);
  });

  it("keeps the stopped container when the ticket moves to review while Docker is read", async () => {
    const { world, janitor, clerk } = await reviewSetup({ status: "ready", dirty: 1 });
    world.onCall = (args) => {
      if (args[0] === "ps") {
        const t = clerk.tickets["o/r#1"];
        if (t !== undefined) t.status = "review";
      }
    };
    await janitor.sweep();
    expect(world.removed).toEqual([]);
  });
});

describe("awaitsRestore", () => {
  const w1 = name("o/r#1");
  const ticket = { track: "o/r#100", status: "review", closed: false };
  const tracks = new Map([["o/r#100", false]]);

  async function view(state: SessionState = "gone", patch: Partial<SessionRecord> = {}) {
    const stateDir = await tempDir();
    const wt = join(stateDir, "worktrees", "o", "r", "1");
    await mkdir(wt, { recursive: true });
    const record: SessionRecord = { ...worker(w1, "o/r#1", wt), ...patch };
    return { stateDir, view: { record, state } as SessionView };
  }

  it("holds for the review setup even when exited.json or activity.json is not JSON, and never throws", async () => {
    const a = await view();
    await mkdir(join(a.stateDir, "sessions", w1), { recursive: true });
    await writeFile(exitedFile(a.stateDir, w1), "not json");
    await expect(awaitsRestore(a.stateDir, a.view, ticket, tracks)).resolves.toBe(true);
    const b = await view();
    await mkdir(join(b.stateDir, "sessions", w1), { recursive: true });
    await writeFile(activityFile(b.stateDir, w1), "not json");
    await expect(awaitsRestore(b.stateDir, b.view, ticket, tracks)).resolves.toBe(true);
  });

  it("holds when reading the ticket throws, so the janitor keeps rather than removes", async () => {
    const a = await view();
    const broken = {
      track: "o/r#100",
      closed: false,
      get status(): string {
        throw new Error("boom");
      },
    };
    await expect(awaitsRestore(a.stateDir, a.view, broken, tracks)).resolves.toBe(true);
  });

  it("does not hold for a running view, a manager, a record without a worktree, or a worktree that is gone", async () => {
    const running = await view("running");
    expect(await awaitsRestore(running.stateDir, running.view, ticket, tracks)).toBe(false);
    const manager = await view("gone", { role: "manager" });
    expect(await awaitsRestore(manager.stateDir, manager.view, ticket, tracks)).toBe(false);
    const bare = await view();
    const { worktree: _, ...noWorktree } = bare.view.record;
    expect(await awaitsRestore(bare.stateDir, { ...bare.view, record: noWorktree }, ticket, tracks)).toBe(false);
    const missing = await view("gone", { worktree: { repoDir: "/r", path: "/nonexistent/klyro/worktree", branch: "klyro/1" } });
    expect(await awaitsRestore(missing.stateDir, missing.view, ticket, tracks)).toBe(false);
  });
});

describe("trackClosures", () => {
  it("reads each registered track's kept copy, and counts one it cannot read, or whose closed is not true, as open", async () => {
    const refs = ["o/r#100", "O/R#101", "o/r#102", "o/r#103"].map(parseTicketRef);
    const registry = { list: async () => refs.map((ref) => ({ ref }) as TrackEntry) };
    const cache = {
      peek: async <T>(key: string): Promise<T | undefined> => {
        if (key.endsWith("#100")) throw new Error("bad cache file");
        if (key.endsWith("#101")) return { closed: "yes" } as T;
        if (key.endsWith("#102")) return { closed: true } as T;
        return undefined;
      },
    };
    expect([...(await trackClosures(registry, cache))]).toEqual([
      ["o/r#100", false],
      ["o/r#101", false],
      ["o/r#102", true],
      ["o/r#103", false],
    ]);
  });
});
