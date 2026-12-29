import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AutoState,
  type AutoUpdateDeps,
  autoFile,
  autoUpdateTick,
  autoUpdateView,
  checkDue,
  newestSkipCounted,
  nextCheckAt,
  readAutoState,
  recordRun,
  RUNNING_MESSAGE,
  runRecordFor,
} from "../src/autoupdate.js";
import { buildProgram } from "../src/cli.js";
import type { Clock } from "../src/clock.js";
import { parseConfig } from "../src/config.js";
import { DecisionStore } from "../src/decisions/store.js";
import { checkAutoUpdate } from "../src/doctor.js";
import { EventBus } from "../src/events/bus.js";
import { runProcess, type Runner, type RunOptions, type RunResult } from "../src/exec.js";
import { JOBS } from "../src/install.js";
import { LockTimeoutError } from "../src/lock.js";
import type { KlyroPaths } from "../src/paths.js";
import { SettingsService } from "../src/settings.js";
import { parseTicketRef } from "../src/refs.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import type { Platform } from "../src/platform/index.js";
import { PREVIOUS_DIR, runUpdate, STAGING_DIR, UpdateError } from "../src/update.js";
import { updatesSchema } from "../src/web/schemas.js";
import { WebViews } from "../src/web/views.js";
import { redactUrl } from "../src/text.js";
import { FakeClock, tempDir, tempPaths } from "./helpers.js";
import { channelPaths, git as gitIn, releaseWorld, type ReleaseWorld, updateCli } from "./release-world.js";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runProcess("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args]);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** Stands in for `./zuke smoke`: what the build writes, marked with the commit it built. */
async function fakeBuild(dir: string): Promise<void> {
  const commit = await git(dir, "rev-parse", "HEAD");
  await mkdir(join(dir, "dist"), { recursive: true });
  await mkdir(join(dir, "node_modules"), { recursive: true });
  await writeFile(join(dir, "dist", "build.json"), JSON.stringify({ commit, dirty: false }));
  // The entry the swap makes executable; a build without it is a failed commit.
  await writeFile(join(dir, "dist", "bin.js"), "");
}

interface Call {
  readonly program: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv | undefined;
}

/** Runs real git, records every call, and lets a test answer some calls itself. */
function recorder(answer: (program: string, args: readonly string[]) => Promise<RunResult | undefined> | RunResult | undefined = () => undefined) {
  const calls: Call[] = [];
  const run: Runner = async (program: string, args: readonly string[], options?: RunOptions) => {
    calls.push({ program, args: [...args], env: options?.env });
    return (await answer(program, args)) ?? runProcess(program, args, options);
  };
  return { run, calls };
}

const fetches = (calls: readonly Call[]) => calls.filter((c) => c.program === "git" && c.args.includes("fetch"));
const MINUTE = 60_000;

/** One bare remote for the whole file (AGENTS.md "Tests"); each test clones it, which is cheap. */
let base: string;
let remote: string;
let author: string;
let first: string;

beforeAll(async () => {
  // Not tempDir(): its files go after each test, and this remote serves the whole file.
  base = await mkdtemp(join(tmpdir(), "klyro-autoupdate-"));
  remote = join(base, "remote.git");
  author = join(base, "author");
  await runProcess("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
  await runProcess("git", ["clone", "--quiet", remote, author]);
  await writeFile(join(author, ".gitignore"), `dist/\nnode_modules/\n${STAGING_DIR}/\n${PREVIOUS_DIR}/\n`);
  await writeFile(join(author, "file.txt"), "one\n");
  await git(author, "add", ".");
  await git(author, "commit", "--quiet", "-m", "one");
  await git(author, "push", "--quiet", "-u", "origin", "main");
  first = await git(author, "rev-parse", "HEAD");
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

let pushed = 0;
/** Pushes a new commit to the remote's main; returns its sha. */
async function pushCommit(): Promise<string> {
  pushed += 1;
  await writeFile(join(author, "file.txt"), `${pushed}\n`);
  await git(author, "commit", "--quiet", "-am", `commit ${pushed}`);
  await git(author, "push", "--quiet");
  return git(author, "rev-parse", "HEAD");
}

/** A clone of the remote at the commit `at`, tracking origin/main, built. */
async function cloneAt(at: string = first): Promise<string> {
  const root = join(await tempDir(), "clone");
  await runProcess("git", ["clone", "--quiet", remote, root]);
  await git(root, "reset", "--quiet", "--hard", at);
  await fakeBuild(root);
  return root;
}

/** A clone one commit behind the remote's main; returns it and the sha it is behind. */
async function behindClone(): Promise<{ root: string; target: string }> {
  const at = await git(author, "rev-parse", "HEAD");
  const root = await cloneAt(at);
  const target = await pushCommit();
  return { root, target };
}

/** A clone at the remote's main. */
async function currentClone(): Promise<string> {
  return cloneAt(await git(author, "rev-parse", "HEAD"));
}

interface TickWorld {
  readonly stateDir: string;
  readonly clock: FakeClock;
  readonly launched: Array<{ argv: readonly string[]; log: string }>;
  readonly calls: Call[];
  tick(overrides?: Partial<AutoUpdateDeps>): ReturnType<typeof autoUpdateTick>;
  state(): Promise<AutoState>;
  write(state: AutoState): Promise<void>;
  config: { updates: { channel: "branch" | "release"; auto: boolean; intervalMinutes: number } };
}

async function world(root: string, options: { channel?: "branch" | "release"; auto?: boolean; intervalMinutes?: number; runner?: ReturnType<typeof recorder> } = {}): Promise<TickWorld> {
  const stateDir = join(await tempDir(), "state");
  const clock = new FakeClock();
  const launched: Array<{ argv: readonly string[]; log: string }> = [];
  const runner = options.runner ?? recorder();
  const config = { updates: { channel: options.channel ?? ("branch" as const), auto: options.auto ?? true, intervalMinutes: options.intervalMinutes ?? 30 } };
  return {
    stateDir,
    clock,
    launched,
    calls: runner.calls,
    config,
    tick: (overrides = {}) =>
      autoUpdateTick({
        config,
        stateDir,
        root,
        run: runner.run,
        clock,
        node: "/usr/bin/node",
        launch: async (argv, launchOptions) => {
          launched.push({ argv: [...argv], log: launchOptions.log });
        },
        alive: () => false,
        ...overrides,
      }),
    state: () => readAutoState(stateDir),
    write: async (state) => {
      await mkdir(join(stateDir, "update"), { recursive: true });
      await writeFile(autoFile(stateDir), JSON.stringify(state));
    },
  };
}

describe("the auto update tick", () => {
  it("does nothing while auto update is off: no git, no launch, no auto.json", async () => {
    const w = await world(await cloneAt(), { auto: false });
    expect(await w.tick()).toEqual({ line: "auto update: off" });
    expect(w.calls).toEqual([]);
    expect(w.launched).toEqual([]);
    expect(existsSync(autoFile(w.stateDir))).toBe(false);
  });

  it("fetches once and records a current clone, with only git commands", async () => {
    const w = await world(await currentClone());
    expect((await w.tick()).line).toBe("auto update: up to date with origin/main");
    expect(fetches(w.calls)).toHaveLength(1);
    expect(w.calls.every((c) => c.program === "git")).toBe(true);
    expect(w.launched).toEqual([]);
    expect(await w.state()).toEqual({ lastCheckAt: new Date(w.clock.now()).toISOString(), last: { outcome: "current", message: "up to date with origin/main" }, skips: 0 });
  });

  it("starts the update to the tracked branch's commit when behind, and waits for the interval after", async () => {
    const { root, target } = await behindClone();
    const w = await world(root);
    expect((await w.tick()).line).toBe(`auto update: started an update to ${target.slice(0, 7)}`);
    expect(w.launched).toEqual([
      { argv: ["/usr/bin/node", join(root, "dist", "bin.js"), "update", "--auto", target], log: join(w.stateDir, "update", "launch.log") },
    ]);
    expect(w.calls.every((c) => c.program === "git")).toBe(true);
    expect((await w.state()).last).toEqual({ outcome: "started", message: `started an update to ${target.slice(0, 7)}` });

    w.clock.advance(MINUTE);
    expect((await w.tick()).line).toBe(`auto update: next check at ${new Date(w.clock.now() - MINUTE + 30 * MINUTE).toISOString()}`);
    expect(w.launched).toHaveLength(1);
  });

  it("skips while an update runs, without counting the skip", async () => {
    const { root } = await behindClone();
    const w = await world(root);
    await w.write({ skips: 2 });
    await writeFile(join(w.stateDir, "update.lock"), `${process.pid}\n`);
    const line = (await w.tick({ alive: () => true })).line;
    expect(line).toBe("auto update: an update is already running");
    expect(w.launched).toEqual([]);
    expect(await w.state()).toMatchObject({ last: { outcome: "skipped", message: "an update is already running" }, skips: 2 });
  });

  it("skips a clone it must not touch, with the reason, and starts nothing", async () => {
    const { root } = await behindClone();
    const w = await world(root);
    const due = () => w.clock.advance(30 * MINUTE);

    await writeFile(join(root, "file.txt"), "edited\n");
    expect((await w.tick()).line).toBe(`auto update: ${root} has local changes; commit or discard them first`);
    await git(root, "commit", "--quiet", "-am", "local");
    due();
    expect((await w.tick()).line).toBe("auto update: this checkout has 1 commit origin/main does not; update it by hand");
    await git(root, "reset", "--quiet", "--hard", "HEAD~1");

    await mkdir(join(root, PREVIOUS_DIR, "dist"), { recursive: true });
    due();
    expect((await w.tick()).line).toBe(`auto update: ${join(root, PREVIOUS_DIR)} holds what an interrupted update left; see README "Update"`);
    await rm(join(root, PREVIOUS_DIR), { recursive: true });

    const failing = recorder((program, args) => (args.includes("fetch") ? { code: 128, stdout: "", stderr: "fatal: could not read from remote" } : undefined));
    due();
    expect((await w.tick({ run: failing.run })).line).toBe("auto update: could not fetch origin/main");
    expect(w.launched).toEqual([]);
    expect((await w.state()).skips).toBe(4);
  });

  it("skips with git's error line, and starts nothing, when the one read of the target fails", async () => {
    const { root } = await behindClone();
    let reads = 0;
    const failing = recorder((_program, args) => {
      if (!args.includes("@{u}^{commit}")) return undefined;
      reads += 1;
      return { code: 128, stdout: "", stderr: "fatal: bad object\nmore\n" };
    });
    const w = await world(root, { runner: failing });
    expect(await w.tick()).toEqual({ line: "auto update: could not read origin/main: fatal: bad object", outcome: "skipped" });
    expect(reads).toBe(1);
    expect(w.launched).toEqual([]);
  });

  it("counts three skips in a row as a doctor warning, and a current check clears it", async () => {
    const root = await currentClone();
    const w = await world(root);
    const paths = await pathsFor(w.stateDir, { updates: { channel: "branch", auto: true } });
    await writeFile(join(root, "file.txt"), "edited\n");
    for (let i = 0; i < 3; i += 1) {
      await w.tick();
      w.clock.advance(30 * MINUTE);
    }
    expect((await w.state()).skips).toBe(3);
    expect(await checkAutoUpdate({ paths })).toEqual({
      status: "warn",
      detail: `skipped the last 3 checks: ${root} has local changes; commit or discard them first`,
      fixes: [{ kind: "page", page: "/updates", label: "Update in System > Updates", command: "klyro update" }],
    });
    await git(root, "checkout", "--quiet", "--", "file.txt");
    expect((await w.tick()).line).toBe("auto update: up to date with origin/main");
    expect((await w.state()).skips).toBe(0);
    expect(await checkAutoUpdate({ paths })).toMatchObject({ status: "ok", detail: `on, every 30 minutes; last checked ${new Date(w.clock.now()).toISOString()}` });
  });

  it("leaves last waiting on the failed commit once a run fails, so the page no longer says it started", async () => {
    const { root, target } = await behindClone();
    const w = await world(root);
    await w.write({ lastCheckAt: new Date(w.clock.now()).toISOString(), last: { outcome: "started", message: `started an update to ${target.slice(0, 7)}` }, skips: 1 });
    await recordRun(w.stateDir, w.clock, { kind: "failed", commit: target, message: "the build failed" });
    const state = await w.state();
    expect(state.last).toEqual({ outcome: "waiting", message: `the update to ${target.slice(0, 7)} failed; waiting for another version or \`klyro update\`` });
    expect(state.skips).toBe(1);
    expect(state.failed?.commit).toBe(target);
  });

  it("waits on a commit whose update failed, and starts again once the branch moves", async () => {
    const { root, target } = await behindClone();
    const w = await world(root);
    await recordRun(w.stateDir, w.clock, { kind: "failed", commit: target, message: `the build of ${target.slice(0, 7)} failed, so nothing changed:\nerror` });
    expect((await w.tick()).line).toBe(`auto update: the update to ${target.slice(0, 7)} failed; waiting for another version or \`klyro update\``);
    expect(w.launched).toEqual([]);
    expect((await w.state()).last?.outcome).toBe("waiting");

    const newer = await pushCommit();
    w.clock.advance(30 * MINUTE);
    await w.tick();
    expect(w.launched.map((l) => l.argv.at(-1))).toEqual([newer]);
  });

  it("reports a started update that never ran, and launches again on the next due check", async () => {
    const { root, target } = await behindClone();
    const w = await world(root);
    const lastCheckAt = new Date(w.clock.now() - 30 * MINUTE).toISOString();
    await w.write({ lastCheckAt, last: { outcome: "started", message: "started an update to x" }, skips: 0 });
    expect((await w.tick()).line).toBe(`auto update: the update started at ${lastCheckAt} did not run; see ${join(w.stateDir, "update", "launch.log")}`);
    expect(w.launched).toEqual([]);
    expect((await w.state()).skips).toBe(1);
    w.clock.advance(30 * MINUTE);
    await w.tick();
    expect(w.launched.map((l) => l.argv.at(-1))).toEqual([target]);
  });

  it("does not report a run that started 1 ms after the check that launched it", async () => {
    const { root, target } = await behindClone();
    const w = await world(root);
    await w.tick();
    const checkedAt = Date.parse((await w.state()).lastCheckAt ?? "");
    await writeFile(join(w.stateDir, "update", "status.json"), JSON.stringify({ state: "failed", startedAt: new Date(checkedAt + 1).toISOString(), by: "auto", pid: 1 }));
    w.clock.advance(30 * MINUTE);
    expect((await w.tick()).line).toBe(`auto update: started an update to ${target.slice(0, 7)}`);
    expect(w.launched).toHaveLength(2);
  });

  it("counts a launch that throws as a skip and still ends normally", async () => {
    const { root } = await behindClone();
    const w = await world(root);
    const result = await w.tick({
      launch: async () => {
        throw new Error("spawn ENOENT");
      },
    });
    expect(result.line).toBe("auto update: could not start the update: spawn ENOENT");
    expect(await w.state()).toMatchObject({ last: { outcome: "skipped", message: "could not start the update: spawn ENOENT" }, skips: 1 });
  });

  it("checks at once after an unreadable or future lastCheckAt", async () => {
    const root = await currentClone();
    const w = await world(root);
    for (const lastCheckAt of ["garbage", new Date(w.clock.now() + 60 * MINUTE).toISOString()]) {
      await w.write({ lastCheckAt, skips: 0 });
      expect((await w.tick()).line).toBe("auto update: up to date with origin/main");
    }
  });

  it("follows the interval setting at the next tick, with no change to the job", async () => {
    const root = await currentClone();
    const w = await world(root);
    const t0 = w.clock.now();
    const at = async (offset: number) => {
      w.clock.time = t0 + offset;
      return (await w.tick()).line;
    };
    expect(await at(0)).toBe("auto update: up to date with origin/main");
    expect(await at(10 * MINUTE)).toMatch(/^auto update: next check at /);
    expect(await at(20 * MINUTE)).toMatch(/^auto update: next check at /);
    expect(fetches(w.calls)).toHaveLength(1);
    expect(await at(29.5 * MINUTE)).toBe("auto update: up to date with origin/main");
    w.config.updates.intervalMinutes = 10;
    expect(await at(39.5 * MINUTE)).toBe("auto update: up to date with origin/main");
    expect(fetches(w.calls)).toHaveLength(3);
    expect(JOBS.find((j) => j.name === "autoupdate")).toEqual({ name: "autoupdate", args: ["update", "--scheduled"], intervalSeconds: 600 });
  });

  it("exits with an error and launches nothing when auto.lock stays held", async () => {
    const { root } = await behindClone();
    const w = await world(root);
    await mkdir(join(w.stateDir, "update"), { recursive: true });
    await writeFile(join(w.stateDir, "update", "auto.lock"), `${process.pid}\n`);
    await expect(w.tick()).rejects.toThrow(/auto\.lock/);
    expect(w.launched).toEqual([]);
  });

  it("keeps both writers' changes when the run and the tick write at once", async () => {
    const { root } = await behindClone();
    const w = await world(root);
    const lock = join(w.stateDir, "update", "auto.lock");
    await mkdir(join(w.stateDir, "update"), { recursive: true });
    await writeFile(lock, `${process.pid}\n`);
    // A clock that never runs out the wait, and lets the other writer go between tries.
    let held = true;
    const yielding: Clock = {
      now: () => w.clock.now(),
      sleep: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        if (held) {
          held = false;
          await rm(lock, { force: true });
        }
      },
    };
    const [tick] = await Promise.all([
      w.tick({ clock: yielding }),
      recordRun(w.stateDir, yielding, { kind: "skipped", message: "the run's own reason" }),
    ]);
    expect(tick.line).toMatch(/^auto update: started an update to /);
    const state = await w.state();
    expect(state).toMatchObject({ skips: 1, skipReason: "the run's own reason" });
    expect(state.lastCheckAt).toBe(new Date(w.clock.now()).toISOString());
  });
});

/** Paths whose config file holds `config`, with state in `stateDir`. */
async function pathsFor(stateDir: string, config: unknown): Promise<KlyroPaths> {
  const paths = { ...(await tempPaths()), stateDir };
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, typeof config === "string" ? config : JSON.stringify(config));
  return paths;
}

/** Paths of the test's own, whose config follows the tracked branch. */
const branchPaths = async () => pathsFor(join(await tempDir(), "state"), { updates: { channel: "branch" } });

describe("auto update's state", () => {
  it("bounds the interval and the skips in the API schema as the config and auto.json do", () => {
    const auto = updatesSchema.shape.auto;
    expect(auto.safeParse({ enabled: true, intervalMinutes: 30, skips: 0 }).success).toBe(true);
    expect(auto.safeParse({ enabled: true, intervalMinutes: 9, skips: 0 }).success).toBe(false);
    expect(auto.safeParse({ enabled: true, intervalMinutes: 1441, skips: 0 }).success).toBe(false);
    expect(auto.safeParse({ enabled: true, intervalMinutes: 30, skips: -1 }).success).toBe(false);
  });

  it("maps how an auto run failed to what it records", () => {
    const sha = "a".repeat(40);
    const lock = new LockTimeoutError("update.lock", "pid 1");
    expect(runRecordFor(lock, sha, false)).toEqual({ kind: "locked" });
    expect(runRecordFor(lock, sha, true)).toEqual({ kind: "skipped", message: lock.message });
    expect(runRecordFor(new UpdateError("the build failed", { kind: "commit" }), sha, true)).toEqual({ kind: "failed", commit: sha, message: "the build failed" });
    expect(runRecordFor(new UpdateError("no upstream"), sha, true)).toEqual({ kind: "skipped", message: "no upstream" });
    expect(runRecordFor("odd", sha, true)).toEqual({ kind: "skipped", message: "odd" });
  });

  it("never writes the credentials in a URL", () => {
    expect(redactUrl("fatal: unable to access 'https://u:secret@github.com/o/r/': 403")).toBe("fatal: unable to access 'https://***@github.com/o/r/': 403");
    expect(redactUrl("ssh://git@host/x and https://github.com/o/r")).toBe("ssh://***@host/x and https://github.com/o/r");
  });

  it("reads a malformed auto.json as empty", async () => {
    const stateDir = join(await tempDir(), "state");
    await mkdir(join(stateDir, "update"), { recursive: true });
    await writeFile(autoFile(stateDir), '{"skips": "many"}');
    expect(await readAutoState(stateDir)).toEqual({ skips: 0 });
    await writeFile(autoFile(stateDir), "not json");
    expect(await readAutoState(stateDir)).toEqual({ skips: 0 });
  });

  it("gives the page the next check time, absent before the first check", async () => {
    const stateDir = join(await tempDir(), "state");
    const config = parseConfig({ updates: { auto: true } });
    expect(await autoUpdateView(config, stateDir)).toEqual({ enabled: true, intervalMinutes: 30, skips: 0 });
    await mkdir(join(stateDir, "update"), { recursive: true });
    await writeFile(autoFile(stateDir), JSON.stringify({ lastCheckAt: "2026-12-10T14:00:00.000Z", skips: 0 }));
    expect((await autoUpdateView(config, stateDir)).nextCheckAt).toBe("2026-12-10T14:30:00.000Z");
  });

  it("shows the next check at the tick that runs it when the interval is not a multiple of 10 minutes", () => {
    const state = { lastCheckAt: "2026-12-10T14:00:00.000Z", skips: 0 };
    expect(nextCheckAt(state, 15)).toBe("2026-12-10T14:20:00.000Z");
    expect(nextCheckAt(state, 45)).toBe("2026-12-10T14:50:00.000Z");
    expect(nextCheckAt(state, 10)).toBe("2026-12-10T14:10:00.000Z");
    // It is the first 10-minute tick at which the check is due, and the tick before it is not.
    const last = Date.parse(state.lastCheckAt);
    expect(checkDue(state, 15, last + 20 * 60_000)).toBe(true);
    expect(checkDue(state, 15, last + 10 * 60_000)).toBe(false);
  });

  it("is reported by doctor: off, a failed commit with its fix, and a config that cannot be read", async () => {
    const stateDir = join(await tempDir(), "state");
    expect(await checkAutoUpdate({ paths: await pathsFor(stateDir, {}) })).toEqual({ status: "ok", detail: "off" });
    const on = await pathsFor(stateDir, { updates: { auto: true, intervalMinutes: 60 } });
    expect(await checkAutoUpdate({ paths: on })).toEqual({ status: "ok", detail: "on, every 60 minutes; not checked yet" });
    await recordRun(stateDir, new FakeClock(), { kind: "skipped", message: "x" });
    await recordRun(stateDir, new FakeClock(), { kind: "skipped", message: "x" });
    await recordRun(stateDir, new FakeClock(), { kind: "skipped", message: "x" });
    await recordRun(stateDir, new FakeClock(), { kind: "failed", commit: "abc1234".padEnd(40, "0"), message: "the build of abc1234 failed, so nothing changed:\nmore" });
    // Both apply: the failed commit is shown.
    const failed = await checkAutoUpdate({ paths: on });
    expect(failed).toEqual({
      status: "warn",
      detail: "the update to abc1234 failed: the build of abc1234 failed, so nothing changed; auto update waits for another version or `klyro update`",
      fixes: [{ kind: "page", page: "/updates", label: "Update in System > Updates", command: "klyro update" }],
    });
    expect(await checkAutoUpdate({ paths: await pathsFor(stateDir, "{ not json") })).toEqual({ status: "warn", detail: "not checked: the config cannot be read" });

    // A warning stays on the Health page: the Now page lists only failed checks under Needs you.
    const dir = await tempDir();
    const clock = new FakeClock();
    const registry = new TrackRegistry(join(dir, "tracks.json"));
    await registry.add(parseTicketRef("o/r#1"), new Date(0));
    const views = new WebViews({
      registry,
      tracks: async () => ({ read: async () => ({ ref: parseTicketRef("o/r#1"), url: "", title: "t", columns: { new: [], ready: [], working: [], review: [], held: [], done: [] }, fresh: true }) as never }),
      sessions: async () => ({ list: async () => [] }),
      store: new DecisionStore({ dir: join(dir, "decisions"), clock }),
      settled: async () => true,
      events: new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} }),
      doctor: async () => [{ name: "auto update", ...failed }],
      config: async () => parseConfig({}),
      settings: new SettingsService({ configFile: join(dir, "config.json"), registry, logFile: join(dir, "settings.log"), clock }),
      clock,
      escalations: async () => [],
    });
    const now = await views.now();
    expect(now.needsYou.some((n) => n.text.startsWith("auto update"))).toBe(false);
    expect(now.health.some((h) => h.name === "auto update" && h.status === "warn")).toBe(true);
  });
});

describe("klyro update --scheduled and --auto", () => {
  interface CliRun {
    out: string;
    failed: boolean;
  }

  /** Runs `klyro update ...args` against `root`, with the build and the new version's runs faked. */
  async function cli(
    root: string,
    paths: KlyroPaths,
    args: readonly string[],
    options: { answer?: (program: string, args: readonly string[]) => Promise<RunResult | undefined> | RunResult | undefined; clock?: Clock; detach?: Platform["detach"] } = {},
  ): Promise<CliRun & { calls: Call[] }> {
    const runner = recorder(async (program, runArgs) => {
      const answered = await options.answer?.(program, runArgs);
      if (answered !== undefined) return answered;
      if (program.endsWith("zuke")) {
        const dir = program.slice(0, -"/zuke".length);
        await fakeBuild(dir);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (program === "/n") return { code: 0, stdout: "", stderr: "" };
      return undefined;
    });
    const result: CliRun = { out: "", failed: false };
    await buildProgram({
      env: {},
      paths,
      root,
      run: runner.run,
      clock: options.clock ?? new FakeClock(),
      ...(options.detach !== undefined ? { detach: options.detach } : {}),
      out: (t) => {
        result.out += t;
      },
      fail: () => {
        result.failed = true;
      },
      interactive: async () => 0,
      install: {
        scheduler: () => ({
          kind: "launchd",
          install: async () => {},
          uninstall: async () => {},
          status: async (name) => ({ name, installed: false, loaded: false, running: false }),
        }),
        env: {},
        paths,
        node: "/n",
        bin: join(root, "dist", "bin.js"),
      },
    }).parseAsync(["node", "klyro", "update", ...args]);
    return { ...result, calls: runner.calls };
  }

  const readJson = async (file: string) => JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;

  it("refuses a malformed sha or a mix of modes, and writes nothing", async () => {
    const paths = await tempPaths();
    const root = await cloneAt();
    const bad = await cli(root, paths, ["--auto", "abc"]);
    expect(bad).toMatchObject({ out: "klyro update: --auto needs a commit sha\n", failed: true });
    for (const sha of ["a".repeat(41), "A".repeat(40), "a".repeat(63)]) {
      expect((await cli(root, paths, ["--auto", sha])).out, sha).toBe("klyro update: --auto needs a commit sha\n");
    }
    // A SHA-256 clone's commit id is taken.
    expect((await cli(root, await tempPaths(), ["--auto", "a".repeat(64)])).out).not.toContain("needs a commit sha");
    for (const args of [["--scheduled", "--auto", first], ["--auto", first, "--from-page"], ["--scheduled", "--force"], ["--auto", first, "--force"]]) {
      expect(await cli(root, paths, args), args.join(" ")).toMatchObject({ out: "klyro update: pick one of --scheduled, --auto, --from-page, and use --force without --scheduled or --auto\n", failed: true });
    }
    expect(existsSync(join(paths.stateDir, "update", "status.json"))).toBe(false);
    expect(existsSync(autoFile(paths.stateDir))).toBe(false);
    expect(existsSync(join(paths.stateDir, "update.lock"))).toBe(false);
  });

  it("ticks from the job without taking the update lock or touching status.json", async () => {
    const paths = await pathsFor(join(await tempDir(), "state"), { updates: { channel: "branch", auto: true } });
    await mkdir(join(paths.stateDir, "update"), { recursive: true });
    const status = '{"state":"succeeded","startedAt":"2026-01-01T00:00:00.000Z","by":"cli","pid":1}\n';
    await writeFile(join(paths.stateDir, "update", "status.json"), status);
    const { root, target } = await behindClone();
    const launched: (readonly string[])[] = [];
    const run = await cli(root, paths, ["--scheduled"], {
      detach: async (argv) => {
        launched.push(argv);
      },
    });
    expect(run.failed).toBe(false);
    expect(run.out).toBe(`auto update: started an update to ${target.slice(0, 7)}\n`);
    expect(launched).toEqual([["/n", join(root, "dist", "bin.js"), "update", "--auto", target]]);
    expect(existsSync(join(paths.stateDir, "update.lock"))).toBe(false);
    expect(await readFile(join(paths.stateDir, "update", "status.json"), "utf8")).toBe(status);
  });

  it("prints off from the job with the default config", async () => {
    const paths = await tempPaths();
    expect(await cli(await cloneAt(), paths, ["--scheduled"])).toMatchObject({ out: "auto update: off\n", failed: false });
  });

  it("records a failed build of the commit, by auto, so the tick does not try it again", async () => {
    const paths = await branchPaths();
    const { root, target } = await behindClone();
    const run = await cli(root, paths, ["--auto", target], { answer: (program) => (program.endsWith("zuke") ? { code: 1, stdout: "", stderr: "tsc: error" } : undefined) });
    expect(run.failed).toBe(true);
    const state = await readAutoState(paths.stateDir);
    expect(state.failed?.commit).toBe(target);
    expect(state.failed?.message.startsWith(`the build of ${target.slice(0, 7)} failed`)).toBe(true);
    expect(await readJson(join(paths.stateDir, "update", "status.json"))).toMatchObject({ by: "auto", state: "failed" });
  });

  it("records a build failure even when removing the worktree fails too", async () => {
    const paths = await branchPaths();
    const { root, target } = await behindClone();
    let built = false;
    await cli(root, paths, ["--auto", target], {
      answer: (program, args) => {
        if (program.endsWith("zuke")) {
          built = true;
          return { code: 1, stdout: "", stderr: "tsc: error" };
        }
        if (built && args.includes("remove")) throw new Error("worktree remove failed");
        return undefined;
      },
    });
    expect((await readAutoState(paths.stateDir)).failed?.commit).toBe(target);
  });

  it("does not record a failure the commit did not cause, and the next tick tries the same commit", async () => {
    const paths = await pathsFor(join(await tempDir(), "state"), { updates: { channel: "branch", auto: true } });
    const { root, target } = await behindClone();
    const fetch128 = (_: string, args: readonly string[]) =>
      args.includes("fetch") ? { code: 128, stdout: "", stderr: "fatal: unable to access 'https://u:secret@github.com/o/r/': denied" } : undefined;
    for (let i = 1; i <= 3; i += 1) {
      const run = await cli(root, paths, ["--auto", target], { answer: fetch128 });
      expect(run.failed).toBe(true);
      expect(await readAutoState(paths.stateDir)).toEqual({
        last: { outcome: "skipped", message: "git fetch failed: fatal: unable to access 'https://***@github.com/o/r/': denied" },
        skips: i,
        skipReason: "git fetch failed: fatal: unable to access 'https://***@github.com/o/r/': denied",
        lastCounted: true,
      });
    }
    // Each launch of the same commit keeps the count, so a run that keeps failing reaches the doctor's warning.
    const relaunch = await world(root);
    await mkdir(join(relaunch.stateDir, "update"), { recursive: true });
    await writeFile(autoFile(relaunch.stateDir), await readFile(autoFile(paths.stateDir), "utf8"));
    expect((await relaunch.tick()).outcome).toBe("started");
    expect((await relaunch.state()).skips).toBe(3);
    // The warning still names why the checks were skipped, not the run just started.
    const relaunchPaths = await pathsFor(relaunch.stateDir, { updates: { channel: "branch", auto: true } });
    expect((await checkAutoUpdate({ paths: relaunchPaths })).detail).toBe(
      "skipped the last 3 checks: git fetch failed: fatal: unable to access 'https://***@github.com/o/r/': denied",
    );
    expect(await readFile(autoFile(paths.stateDir), "utf8")).not.toContain("secret");
    const doctor = await checkAutoUpdate({ paths });
    expect(doctor.detail).toContain("https://***@github.com/o/r");
    expect(doctor.detail).not.toContain("secret");

    await writeFile(join(root, "file.txt"), "edited\n");
    await cli(root, paths, ["--auto", target]);
    expect(await readAutoState(paths.stateDir)).toMatchObject({ last: { outcome: "skipped", message: `${root} has local changes; commit or discard them first` }, skips: 4 });
    expect((await readAutoState(paths.stateDir)).failed).toBeUndefined();
    await git(root, "checkout", "--quiet", "--", "file.txt");

    const w = await world(root);
    await mkdir(join(w.stateDir, "update"), { recursive: true });
    await writeFile(autoFile(w.stateDir), await readFile(autoFile(paths.stateDir), "utf8"));
    await w.tick();
    expect(w.launched.map((l) => l.argv.at(-1))).toEqual([target]);
  });

  it("does not record a rename error during the swap as a failed commit", async () => {
    const { root } = await behindClone();
    const error = await runUpdate({
      root,
      run: runProcess,
      stateDir: await tempDir(),
      channel: "branch",
      out: () => {},
      build: async (dir) => {
        await fakeBuild(dir);
        await rm(join(dir, "node_modules"), { recursive: true });
        return { code: 0, stdout: "", stderr: "" };
      },
      klyro: async () => ({ code: 0, stdout: "", stderr: "" }),
      jobsInstalled: async () => false,
      quiet: (fn) => fn(),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpdateError);
    expect((error as UpdateError).kind).toBeUndefined();
    const notStarting = await runUpdate({
      root: (await behindClone()).root,
      run: runProcess,
      stateDir: await tempDir(),
      channel: "branch",
      out: () => {},
      build: async (dir) => {
        await fakeBuild(dir);
        return { code: 0, stdout: "", stderr: "" };
      },
      klyro: async () => ({ code: 1, stdout: "", stderr: "SyntaxError" }),
      jobsInstalled: async () => false,
      quiet: (fn) => fn(),
    }).catch((e: unknown) => e);
    expect((notStarting as UpdateError).kind).toBe("commit");
  });

  it("refuses, without recording a failed commit, when a push lands between the tick and the run", async () => {
    const paths = await branchPaths();
    const { root, target } = await behindClone();
    const newer = await pushCommit();
    let built = 0;
    const run = await cli(root, paths, ["--auto", target], {
      answer: (program) => {
        if (program.endsWith("zuke")) built += 1;
        return undefined;
      },
    });
    expect(run.failed).toBe(true);
    expect(run.out).toContain(`origin/main moved to ${newer.slice(0, 7)} after the check that started this update to ${target.slice(0, 7)}`);
    expect(built).toBe(0);
    const state = await readAutoState(paths.stateDir);
    expect(state.failed).toBeUndefined();
    expect(state).toMatchObject({ last: { outcome: "skipped" }, skips: 1 });
    expect(await git(root, "rev-parse", "HEAD")).not.toBe(newer);
  });

  it("passes the quiet git environment only on the auto run", async () => {
    const { root, target } = await behindClone();
    const auto = await cli(root, await branchPaths(), ["--auto", target], { answer: (program) => (program.endsWith("zuke") ? { code: 1, stdout: "", stderr: "" } : undefined) });
    const env = fetches(auto.calls)[0]?.env;
    expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" });
    const plain = await cli(root, await branchPaths(), [], { answer: (program) => (program.endsWith("zuke") ? { code: 1, stdout: "", stderr: "" } : undefined) });
    expect(fetches(plain.calls)).toHaveLength(1);
    expect(fetches(plain.calls)[0]?.env).toBeUndefined();
  });

  it("notes a run refused by the update lock, keeping the skips and the failed commit", async () => {
    const paths = await branchPaths();
    const { root, target } = await behindClone();
    await mkdir(join(paths.stateDir, "update"), { recursive: true });
    const failed = { commit: "a".repeat(40), at: "2026-12-10T12:00:00.000Z", message: "the build of aaaaaaa failed" };
    await writeFile(autoFile(paths.stateDir), JSON.stringify({ skips: 2, failed }));
    await writeFile(join(paths.stateDir, "update.lock"), `${process.pid}\n`);
    expect((await cli(root, paths, ["--auto", target])).failed).toBe(true);
    expect(await readAutoState(paths.stateDir)).toEqual({ last: { outcome: "skipped", message: "an update is already running" }, skips: 2, failed });
  });

  it("clears the failed commit and the skips after any successful run, and warns when it cannot record that", async () => {
    const paths = await branchPaths();
    const { root, target } = await behindClone();
    await mkdir(join(paths.stateDir, "update"), { recursive: true });
    await writeFile(autoFile(paths.stateDir), JSON.stringify({ skips: 2, failed: { commit: "a".repeat(40), at: "2026-12-10T12:00:00.000Z", message: "x" } }));
    const run = await cli(root, paths, []);
    expect(run.failed).toBe(false);
    expect(await readAutoState(paths.stateDir)).toEqual({ skips: 0 });
    expect(await git(root, "rev-parse", "HEAD")).toBe(target);

    const next = await pushCommit();
    await writeFile(join(paths.stateDir, "update", "auto.lock"), `${process.pid}\n`);
    const locked = await cli(root, paths, ["--auto", next]);
    expect(locked.out).toContain("warning: could not record auto update state\n");
    expect(locked.failed).toBe(false);
    expect(await readJson(join(paths.stateDir, "update", "status.json"))).toMatchObject({ by: "auto", state: "succeeded" });
  });
});

describe("auto update on the channel release", () => {
  let w: ReleaseWorld;
  beforeAll(async () => {
    w = await releaseWorld();
  });
  afterAll(() => w.end());

  it.each<[string, (repos: { root: string; remote: string }, paths: KlyroPaths) => Promise<unknown>]>([
    ["a newer release", ({ remote }) => w.sign(remote, "v0.3.0", w.commits.top)],
    ["a deleted tag", async ({ root, remote }) => { for (const repo of [root, remote]) await gitIn(repo, "tag", "-d", "v0.2.0"); }],
    ["another channel", (_repos, paths) => writeFile(paths.configFile, JSON.stringify({ updates: { channel: "branch", auto: true } }))],
  ])("builds nothing when its commit is no longer the answer: %s", async (_name, change) => {
    const repos = await w.make();
    const paths = await channelPaths("release");
    for (const repo of [repos.remote, repos.root]) await w.sign(repo, "v0.2.0", w.commits.next);
    await gitIn(repos.root, "tag", "-d", "v0.2.0");
    await gitIn(repos.root, "fetch", "--quiet", "origin", "refs/tags/v0.2.0:refs/tags/v0.2.0");
    await change(repos, paths);
    const run = await updateCli(repos.root, paths, ["--auto", w.commits.next]);
    expect(run).toMatchObject({ builds: 0, failed: true });
    const state = await readAutoState(paths.stateDir);
    expect(state).toMatchObject({ skips: 1, last: { outcome: "skipped" } });
    expect(state).not.toHaveProperty("failed");
  });

  it("follows signed releases when the config turns auto update on and names no channel", async () => {
    const { root, remote } = await w.make();
    const paths = await pathsFor(join(await tempDir(), "state"), { updates: { auto: true } });
    const clock = new FakeClock();
    const none = await updateCli(root, paths, ["--scheduled"], { clock });
    expect(none).toMatchObject({ failed: false, launched: [], out: expect.stringContaining("no signed release newer than") as string });
    expect((await readAutoState(paths.stateDir)).last).toMatchObject({ outcome: "current" });

    await w.sign(remote, "v0.2.0", w.commits.next);
    clock.advance(60 * MINUTE);
    expect((await updateCli(root, paths, ["--scheduled"], { clock })).launched).toEqual([`update --auto ${w.commits.next}`]);
  }, 60_000);

  it("forgets a failed commit once a check finds nothing or another target, and names both while the check is refused", async () => {
    const { root, remote } = await w.make();
    const paths = await channelPaths("release");
    const failed = { commit: w.commits.top, at: "2026-12-10T09:00:00.000Z", message: "the build failed" };
    const clock = new FakeClock();
    const fail = async () => {
      await mkdir(dirname(autoFile(paths.stateDir)), { recursive: true });
      await writeFile(autoFile(paths.stateDir), JSON.stringify({ skips: 0, failed }));
    };
    const check = () => {
      clock.advance(60 * 60_000);
      return updateCli(root, paths, ["--scheduled"], { clock });
    };
    await fail();
    expect(await readAutoState(paths.stateDir)).toMatchObject({ failed });
    await check();
    expect(await readAutoState(paths.stateDir)).toMatchObject({ last: { outcome: "current" } });
    expect(await readAutoState(paths.stateDir)).not.toHaveProperty("failed");

    await fail();
    await gitIn(remote, "tag", "-a", "-m", "m", "v0.3.0", w.commits.top);
    await check();
    expect(await readAutoState(paths.stateDir)).toMatchObject({ failed, skips: 1, skipCode: "refused" });
    const doctor = await checkAutoUpdate({ paths });
    expect(doctor).toMatchObject({ status: "warn", detail: expect.stringMatching(/^the update to \w{7} failed: the build failed; the newest check was skipped: the release v0\.3\.0 is refused: it is not signed/) as string });
    expect(doctor).not.toHaveProperty("fixes");

    for (const repo of [remote, root]) await gitIn(repo, "tag", "-d", "v0.3.0");
    await w.sign(remote, "v0.2.0", w.commits.next);
    // Another target settles it also when an interrupted update's files then stop the tick.
    await mkdir(join(root, PREVIOUS_DIR, "dist"), { recursive: true });
    await check();
    const left = await readAutoState(paths.stateDir);
    expect(left).toMatchObject({ last: { outcome: "skipped", message: expect.stringContaining("interrupted update") as string } });
    expect(left).not.toHaveProperty("failed");
    await rm(join(root, PREVIOUS_DIR), { recursive: true });
    await fail();
    expect(await readAutoState(paths.stateDir)).toMatchObject({ failed });
    const run = await check();
    expect(run.launched).toEqual([`update --auto ${w.commits.next}`]);
    expect(await readAutoState(paths.stateDir)).not.toHaveProperty("failed");
  }, 60_000);
});

it("knows whether the newest check was a counted skip, whatever its text says", async () => {
  const { stateDir } = await channelPaths("branch");
  const clock = new FakeClock();
  const counted = async () => newestSkipCounted(await readAutoState(stateDir));
  await recordRun(stateDir, clock, { kind: "skipped", message: RUNNING_MESSAGE });
  expect(await counted()).toBe(true);
  // The same text, from a skip that does not count.
  await recordRun(stateDir, clock, { kind: "locked" });
  expect(await readAutoState(stateDir)).toMatchObject({ skips: 1, skipReason: RUNNING_MESSAGE, last: { outcome: "skipped", message: RUNNING_MESSAGE } });
  expect(await counted()).toBe(false);
  for (const record of [{ kind: "failed", commit: "c".repeat(40), message: "the build failed" }, { kind: "succeeded" }] as const) {
    await recordRun(stateDir, clock, { kind: "skipped", message: "it has local changes" });
    expect(await counted()).toBe(true);
    await recordRun(stateDir, clock, record);
    expect(await counted(), record.kind).toBe(false);
  }
});
