/**
 * Pins every program Klyro starts to clone, fetch and ask GitHub, and the
 * doctor's `gh` probe, as main does before the repo access moves into
 * src/github (klyro-sh/klyro#279). A change behind `RepoAccess` that alters a
 * program, an argument (credential options and URLs included) or a timeout
 * fails here. The golden file test/fixtures/state-279/golden/calls.json was
 * captured on main; the temp folder is written as `<state>`.
 */
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import type { KlyroEvent, NewEvent } from "../src/events/bus.js";
import type { Runner, RunOptions } from "../src/exec.js";
import { FindingStore } from "../src/findings.js";
import { Janitor, type JanitorDeps } from "../src/janitor/janitor.js";
import { emptyState } from "../src/pipeline/state.js";
import { openChecked } from "../src/quality/checked.js";
import { remoteDefaultBranch, Workspaces } from "../src/sessions/git.js";
import { SessionRegistry, type SessionRecord } from "../src/sessions/registry.js";
import type { WorktreeGit } from "../src/sessions/safe-git.js";
import type { SessionState, SessionView } from "../src/sessions/service.js";
import type { TicketRef } from "../src/refs.js";
import { runDoctor, type DoctorDeps } from "../src/doctor.js";
import { FakeClock, fakeGraphQlFetch, fakeRunner, tempDir, tempPaths } from "./helpers.js";

const GOLDEN = join(import.meta.dirname, "fixtures", "state-279", "golden");

interface Call {
  readonly program: string;
  readonly args: readonly string[];
  readonly timeoutMs: number | undefined;
}

/** A Runner that records `{ program, args, timeoutMs }` and answers from `answer`. */
function recorder(answer: (program: string, args: readonly string[]) => { code: number; stdout?: string; stderr?: string }) {
  const calls: Call[] = [];
  const run: Runner = async (program, args, options?: RunOptions) => {
    calls.push({ program, args: [...args], timeoutMs: options?.timeoutMs });
    const result = answer(program, args);
    return { code: result.code, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
  return { run, calls };
}

/** The calls with every temp folder (as given and as its real path) written as `<state>`. */
async function scrubbed(calls: readonly Call[], dirs: readonly string[]): Promise<Call[]> {
  const all = [...new Set([...dirs, ...(await Promise.all(dirs.map((d) => realpath(d).catch(() => d))))])].sort((a, b) => b.length - a.length);
  const scrub = (text: string) => all.reduce((t, d) => t.split(d).join("<state>"), text);
  return calls.map((c) => ({ program: c.program, args: c.args.map(scrub), timeoutMs: c.timeoutMs }));
}

const allOk = () => ({ code: 0 });

async function cloneCalls(): Promise<Call[]> {
  const state = await tempDir();
  const { run, calls } = recorder(allOk);
  await new Workspaces(run, state).ensureClone("o", "r");
  return scrubbed(calls, [state]);
}

async function refetchCalls(): Promise<Call[]> {
  const state = await tempDir();
  await mkdir(join(state, "repos", "o", "r", ".git"), { recursive: true });
  const { run, calls } = recorder(allOk);
  await new Workspaces(run, state).ensureClone("o", "r");
  return scrubbed(calls, [state]);
}

async function defaultBranchCalls(): Promise<Call[]> {
  const calls: Call[] = [];
  const git: WorktreeGit = async (args, timeoutMs) => {
    calls.push({ program: "git", args: [...args], timeoutMs });
    return { code: 0, stdout: "ref: refs/heads/main\tHEAD\n", stderr: "" };
  };
  const answer = await remoteDefaultBranch(git, "o", "r");
  expect(answer).toEqual({ branch: "main" });
  return calls;
}

async function checkedCalls(): Promise<Call[]> {
  const state = await tempDir();
  const { run, calls } = recorder((_program, args) => ({ code: args.includes("cat-file") ? 1 : 0 }));
  await openChecked(run, state, new FakeClock(), "o", "r").fetch(["a".repeat(40)]);
  return scrubbed(calls, [state]);
}

async function doctorCalls(): Promise<Call[]> {
  const viewerBody = {
    data: { viewer: { login: "octo" }, rateLimit: { remaining: 4900, limit: 5000, resetAt: "2026-12-10T13:00:00Z" } },
  };
  const allToolsWork = (program: string) => ({ code: 0, stdout: program === "claude" ? "2.1.336 (Claude Code)\n" : program === "tmux" ? "tmux 3.5a\n" : `${program} 1.0\nmore` });
  const calls: Call[] = [];
  const fake = fakeRunner(allToolsWork);
  const run: Runner = async (program, args, options) => {
    calls.push({ program, args: [...args], timeoutMs: options?.timeoutMs });
    return fake.run(program, args, options);
  };
  const paths = await tempPaths();
  const deps: DoctorDeps = {
    env: { GITHUB_TOKEN: "test-token" },
    paths,
    run,
    platform: "darwin",
    nodeVersion: "v26.13.1",
    github: { fetch: fakeGraphQlFetch({ body: viewerBody }).fetch, throttle: false },
    keyExchange: async () => ({ protocol: "TLSv1.3", group: "X25519MLKEM768" }),
  };
  await runDoctor(deps);
  return calls.filter((c) => c.program === "gh");
}

// --- The janitor's PR-head fetch: World and setup copied from test/janitor.test.ts ---

/** A fake commit id: git ids are 40 hex digits. */
const sha = (s: string) => s.padEnd(40, "0");

interface Tree {
  dirty?: number;
  head: string;
  unpushed?: number;
  ignored?: string[];
  reflog?: string[];
  detachedUnheld?: number;
  submodule?: boolean;
}

class World {
  readonly calls: string[][] = [];
  /** Each call as `{ program, args, timeoutMs }`, in the order of `calls`. */
  readonly records: Call[] = [];
  readonly trees = new Map<string, Tree>();
  readonly branches = new Map<string, string>();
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
    this.records.push({ program, args: [...args], timeoutMs: options?.timeoutMs });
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
  tracks?: () => Promise<ReadonlyMap<string, boolean>>;
}

function worker(n: string, ref = "o/r#1"): SessionRecord {
  return { name: n, role: "worker", ref, cwd: "/", startedAt: "2026-12-01T00:00:00.000Z" };
}

async function setup(options: SetupOptions = {}) {
  const stateDir = await tempDir();
  await mkdir(join(stateDir, "repos", "o", "r", ".git"), { recursive: true });
  const world = new World(stateDir);
  const clock = new FakeClock();
  const registry = new SessionRegistry(join(stateDir, "sessions.json"));
  const events: Array<{ track: TicketRef; events: NewEvent[] }> = [];
  const live = new Set(options.live ?? []);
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
  return { stateDir, world, janitor: new Janitor(deps) };
}

/** The steps of test/janitor.test.ts's "fetches a finished ticket's PR heads once" test. */
async function janitorPullCalls(): Promise<Call[]> {
  const merged: KlyroEvent = { id: 1, at: "2026-11-01T00:00:00.000Z", type: "merged", track: "o/r#100", ticket: "o/r#1", pr: "o/r#10", detail: "" };
  const { world, janitor, stateDir } = await setup({ tickets: { "o/r#1": { status: "done", closed: true }, "o/r#2": { status: "done", closed: true } }, events: [merged] });
  await world.addWorktree(1, { head: "a1", unpushed: 2 });
  await world.addWorktree(2, { head: "b2", unpushed: 1 });
  world.onCall = (args) => {
    if (args.includes("fetch")) {
      const tree = world.trees.get(world.wt(1));
      if (tree !== undefined) tree.unpushed = 0;
    }
  };
  await janitor.sweep();
  const fetches = world.records.filter((c) => c.args.includes("fetch"));
  expect(fetches).toHaveLength(1);
  return scrubbed(fetches.slice(0, 1), [stateDir]);
}

describe("repo access golden calls", () => {
  it("clones, fetches, asks GitHub and probes gh as main does", async () => {
    const golden = {
      clone: await cloneCalls(),
      refetch: await refetchCalls(),
      "default-branch": await defaultBranchCalls(),
      checked: await checkedCalls(),
      doctor: await doctorCalls(),
      "janitor-pull": await janitorPullCalls(),
    };
    // Each capture reached its network call.
    expect(golden.clone.some((c) => c.program === "gh")).toBe(true);
    for (const name of ["refetch", "default-branch", "checked", "janitor-pull"] as const) {
      expect(golden[name].some((c) => c.args.includes("credential.helper=!gh auth git-credential"))).toBe(true);
    }
    expect(golden.doctor).not.toEqual([]);
    await expect(`${JSON.stringify(golden, null, 2)}\n`).toMatchFileSnapshot(join(GOLDEN, "calls.json"));
  });
});
