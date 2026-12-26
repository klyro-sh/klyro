import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { After, Clock } from "../src/clock.js";
import { buildProgram } from "../src/cli.js";
import { runProcess } from "../src/exec.js";
import { JOURNAL_NAME, KILL_GRACE_MS, type OnSignals, prove, type ProveDeps } from "../src/quality/proof.js";
import { HEARTBEAT_MS, LOAD_WAIT_MS, POLL_MS, type ProveQueue, realProveQueue, removeStale, STALE_MS, takeTurn, TURN_ENV, TURN_FILE, TURN_WAIT_MS, waitForLoad } from "../src/quality/prove-queue.js";
import { FakeClock, tempPaths } from "./helpers.js";

/** The 1-minute load average the machine's own queue reads, or undefined for the real one. */
const machine = vi.hoisted(() => ({ load: undefined as number | undefined }));
vi.mock("node:os", async (importOriginal) => {
  const os = await importOriginal<typeof import("node:os")>();
  return { ...os, loadavg: () => (machine.load === undefined ? os.loadavg() : [machine.load, machine.load, machine.load]) };
});

/** The error the next link back fails with, or undefined for the real link. */
const broken = vi.hoisted(() => ({ link: undefined as string | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const link: typeof fs.link = async (from, to) => {
    if (broken.link !== undefined) throw Object.assign(new Error(`${broken.link}: link refused`), { code: broken.link });
    await fs.link(from, to);
  };
  return { ...fs, link };
});

// The suite itself may run inside a proof, which sets this for its test command.
const { [TURN_ENV]: _held, ...cleanEnv } = process.env;
const env: NodeJS.ProcessEnv = { ...cleanEnv, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const SRC = join(import.meta.dirname, "..", "src");

let root = "";
/** The repo every test copies: a test cut off at its time limit leaves its journal behind, which would fail each later test on the same repo. */
let template = "";
let repo = "";
/** The child of the two-process test as plain JavaScript: Node's own type stripping refuses some of src/. */
let dist = "";
let n = 0;

async function git(dir: string, ...args: string[]): Promise<string> {
  const config = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "maintenance.auto=false"];
  const result = await runProcess("git", ["-C", dir, ...config, ...args], { env });
  expect(result.code, result.stderr).toBe(0);
  return result.stdout.trim();
}

/**
 * Records each run in $LOG (what src/a.txt held, the turn variable, whether $LOCK was there), then does what
 * $DO asks, and passes only with the PR's src/a.txt.
 */
const CHECK = `import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
const a = readFileSync("src/a.txt", "utf8").trim();
appendFileSync(process.env.LOG, JSON.stringify({ a, turn: process.env.KLYRO_PROVE_TURN, lock: existsSync(process.env.LOCK), at: Date.now() }) + "\\n");
if (process.env.DO === "delete-queue" && a === "old") rmSync(process.env.QUEUE, { recursive: true });
if (process.env.DO === "head-fails") process.exit(1);
if (process.env.DO === "always-passes") process.exit(0);
if (process.env.DO === "hang") setInterval(() => {}, 1000);
else process.exit(a === "new" ? 0 : 1);
`;

/** A repo with origin/main and a PR branch that a proof proves. `gone.gen` is ignored, tracked at the base and deleted by the PR. */
async function makeRepo(dir: string): Promise<void> {
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "test"));
  await mkdir(join(dir, ".klyro"));
  await git(dir, "init", "-q", "-b", "main");
  await writeFile(join(dir, ".klyro", "proof.json"), JSON.stringify({ version: 1, command: ["node", "check.mjs"] }));
  await writeFile(join(dir, "check.mjs"), CHECK);
  await writeFile(join(dir, "src", "a.txt"), "old\n");
  await writeFile(join(dir, "src", "gone.gen"), "tracked\n");
  await writeFile(join(dir, ".gitignore"), "*.gen\n");
  await git(dir, "add", "-A", "-f");
  await git(dir, "commit", "-qm", "base");
  await git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  await git(dir, "checkout", "-q", "-b", "pr");
  await writeFile(join(dir, "src", "a.txt"), "new\n");
  await writeFile(join(dir, "test", "a.test.txt"), "t\n");
  await unlink(join(dir, "src", "gone.gen"));
  await git(dir, "add", "-A");
  await git(dir, "commit", "-qm", "pr");
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "klyro-prove-queue-")));
  template = join(root, "template");
  dist = join(root, "dist");
  await makeRepo(template);
});

let repos = 0;
beforeEach(async () => {
  repos += 1;
  repo = join(root, `repo-${repos}`);
  await cp(template, repo, { recursive: true });
});

afterAll(async () => {
  if (root !== "") await rm(root, { recursive: true, force: true });
});

/** Bundles a TypeScript entry into `dist/<name>.mjs`, with its dependencies, for a test that starts it as a process. */
async function bundle(name: string, entry: string): Promise<string> {
  await build({
    configFile: false,
    logLevel: "silent",
    publicDir: false,
    ssr: { noExternal: true },
    build: { ssr: true, outDir: join(dist, name), minify: false, rolldownOptions: { input: { [name]: entry }, output: { entryFileNames: "[name].mjs", chunkFileNames: "[name]-[hash].mjs" } } },
  });
  return join(dist, name, `${name}.mjs`);
}

const present = (path: string) => lstat(path).then(() => true, () => false);

/** A clock whose sleeps also run a step, so a test acts at a chosen poll. */
class SteppedClock extends FakeClock {
  constructor(private readonly step: (poll: number) => void | Promise<void> = () => undefined) {
    super();
  }
  override async sleep(ms: number): Promise<void> {
    await super.sleep(ms);
    await this.step(this.sleeps.length);
  }
}

interface Setup {
  readonly folder: string;
  readonly lock: string;
  readonly lines: string[];
  readonly queue: ProveQueue;
  /** Fires the running heartbeats, and waits until they are done. */
  readonly beat: () => Promise<void>;
  readonly beats: Set<() => Promise<void>>;
  readonly deps: ProveDeps;
  readonly out: string;
  readonly runs: () => Promise<{ a: string; turn?: string; lock: boolean; at: number }[]>;
}

/** A queue folder, a log and an out file of the test's own, with no load and a fake clock. */
function setup(over: { queue?: Partial<ProveQueue>; deps?: Partial<ProveDeps>; env?: NodeJS.ProcessEnv; clock?: Clock } = {}): Setup {
  n += 1;
  const folder = join(root, `queue-${n}`);
  const lock = join(folder, TURN_FILE);
  const log = join(root, `log-${n}`);
  const lines: string[] = [];
  const beats = new Set<() => Promise<void>>();
  const queue: ProveQueue = {
    folder,
    load: () => 0,
    cores: () => 10,
    clock: over.clock ?? new FakeClock(),
    every: (ms, fn) => {
      expect(ms).toBe(HEARTBEAT_MS);
      beats.add(fn);
      return () => beats.delete(fn);
    },
    ...over.queue,
  };
  const deps: ProveDeps = {
    run: runProcess,
    env: { ...env, LOG: log, LOCK: lock, QUEUE: folder, ...over.env },
    after: () => () => undefined,
    clock: queue.clock,
    signals: () => () => undefined,
    queue,
    out: (line) => lines.push(line),
    ...over.deps,
  };
  const runs = async () => {
    const text = await readFile(log, "utf8").catch(() => "");
    return text.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as { a: string; turn?: string; lock: boolean; at: number });
  };
  return { folder, lock, lines, queue, beat: async () => void (await Promise.all([...beats].map((fn) => fn()))), beats, deps, out: join(root, `out-${n}.json`), runs };
}

const run = (s: Setup, over: Partial<ProveDeps> = {}) => prove({ dir: repo, base: "origin/main", out: s.out }, { ...s.deps, ...over });
const journal = () => join(repo, ".git", JOURNAL_NAME);

/** The worktree holds the PR's files, and neither the journal nor the lock is left. */
async function expectClean(s: Setup): Promise<void> {
  expect(await readFile(join(repo, "src/a.txt"), "utf8")).toBe("new\n");
  expect(await git(repo, "status", "--porcelain")).toBe("");
  expect(await present(journal())).toBe(false);
  expect(await present(s.lock)).toBe(false);
  expect(s.beats.size).toBe(0);
}

const holdBy = async (s: Setup, token = "someone") => {
  await mkdir(s.folder, { mode: 0o700, recursive: true });
  await writeFile(s.lock, token);
};
const io = (s: Setup, interrupted = () => false) => ({ say: (l: string) => void s.lines.push(l), interrupted });
/** Signals a test sends itself. */
function signaller(): { signals: OnSignals; send: (s: NodeJS.Signals) => void } {
  let handler: ((s: NodeJS.Signals) => void) | undefined;
  return {
    signals: (h) => {
      handler = h;
      return () => undefined;
    },
    send: (s) => handler?.(s),
  };
}
const WAITING = "Waiting for another klyro prove on this machine to end, up to 60 minutes.";

describe("the turn", () => {
  it("runs the second of two real proofs only after the first ended, and says what it waits for", async () => {
    const folder = join(root, "shared-queue");
    const script = join(root, "prove-child.ts");
    await writeFile(
      script,
      `import { runProcess } from ${JSON.stringify(join(SRC, "exec.ts"))};
import { prove } from ${JSON.stringify(join(SRC, "quality/proof.ts"))};
import { realProveQueue } from ${JSON.stringify(join(SRC, "quality/prove-queue.ts"))};
const [dir = "", folder = ""] = process.argv.slice(2);
// The test sends "go" once the other proof waits, and "free" once it ended: no process polls or sleeps.
const waits: Record<string, PromiseWithResolvers<void>> = { go: Promise.withResolvers(), free: Promise.withResolvers() };
process.on("message", (name) => waits[String(name)]?.resolve());
const real = realProveQueue();
let holding = false;
let sleeps = 0;
const queue = {
  ...real,
  folder,
  load: () => 0,
  every: (ms: number, fn: () => Promise<void>) => {
    holding = true;
    return real.every(ms, fn);
  },
  clock: {
    now: () => Date.now(),
    sleep: async () => {
      if (++sleeps > 1) throw new Error("the turn was not free when the other proof ended");
      await waits.free?.promise;
    },
  },
};
const run: typeof runProcess = async (...args) => {
  if (holding) await waits.go?.promise;
  return runProcess(...args);
};
const end = await prove({ dir, base: "origin/main", out: dir + ".json" }, { run, env: process.env, queue, out: (line) => console.log(line) });
process.exitCode = end.code;
process.disconnect();
`,
    );
    const entry = await bundle("prove-child", script);
    // The proof that holds the turn goes on only once the other said that it waits, so the two always overlap.
    const children: ChildProcess[] = [];
    const tell = (name: string) => children.filter((c) => c.connected).forEach((c) => c.send(name));
    const start = async (name: string) => {
      const dir = join(root, name);
      await makeRepo(dir);
      return () =>
        new Promise<{ code: number | null; output: string; log: string; result: string }>((resolve) => {
          const log = join(root, `${name}.log`);
          const child = spawn(process.execPath, [entry, dir, folder], { env: { ...env, LOG: log, LOCK: join(folder, TURN_FILE) }, stdio: ["ignore", "pipe", "inherit", "ipc"] });
          children.push(child);
          let output = "";
          child.stdout?.on("data", (d: Buffer) => {
            const told = output.includes(WAITING);
            output += d.toString();
            // Once only: a later line may come from a child that is already closing its channel.
            if (!told && output.includes(WAITING)) tell("go");
          });
          child.on("close", (code) => {
            tell("free");
            resolve({ code, output, log, result: `${dir}.json` });
          });
        });
    };
    const [one, two] = [await start("one"), await start("two")];
    const ends = await Promise.all([one(), two()]);
    expect(ends.map((e) => e.code), ends.map((e) => e.output).join("\n")).toEqual([0, 0]);
    const timed = await Promise.all(
      ends.map(async (e) => ({
        output: e.output,
        // Written as the last step before the turn is given back.
        ended: (await stat(e.result)).mtimeMs,
        runs: (await readFile(e.log, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { at: number }),
      })),
    );
    timed.sort((a, b) => (a.runs[0]?.at ?? 0) - (b.runs[0]?.at ?? 0));
    const [first, second] = timed;
    expect(second?.runs[0]?.at).toBeGreaterThanOrEqual(Math.floor(first?.ended ?? Infinity));
    expect(first?.output).not.toContain("Waiting");
    expect(second?.output.split("\n").filter((l) => l === WAITING)).toHaveLength(1);
  });

  it("holds the lock during both runs through the CLI, and removes it", async () => {
    const s = setup();
    const paths = await tempPaths();
    let output = "";
    const program = buildProgram({
      env: s.deps.env as Record<string, string>,
      paths,
      run: runProcess,
      out: (text) => (output += text),
      fail: () => expect.unreachable("the proof passes"),
      interactive: async () => 0,
      clock: new FakeClock(),
      proveQueue: s.queue,
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", "prove", "--dir", repo, "--base", "origin/main", "--out", s.out]);
    expect(output).toContain("Proved:");
    expect(await s.runs()).toMatchObject([{ a: "new", lock: true, turn: "held" }, { a: "old", lock: true, turn: "held" }]);
    expect((await stat(s.folder)).mode & 0o777).toBe(0o700);
    expect(await readdir(paths.stateDir).catch(() => [])).toEqual([]);
    await expectClean(s);
  });

  it("has its default folder in the temp folder, named after the user", () => {
    expect(realProveQueue().folder).toBe(join(tmpdir(), `klyro-prove-${process.getuid?.()}`));
  });

  it("holds the lock in the default folder when the prove command has no queue injected", async () => {
    const temp = join(root, "default-tmp");
    await mkdir(temp);
    const folder = join(temp, `klyro-prove-${process.getuid?.()}`);
    const s = setup({ env: { LOCK: join(folder, TURN_FILE) } });
    const paths = await tempPaths();
    let output = "";
    const before = process.env.TMPDIR;
    try {
      process.env.TMPDIR = temp;
      machine.load = 0;
      const program = buildProgram({
        env: s.deps.env as Record<string, string>,
        paths,
        run: runProcess,
        out: (text) => (output += text),
        fail: () => expect.unreachable("the proof passes"),
        interactive: async () => 0,
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", "prove", "--dir", repo, "--base", "origin/main", "--out", s.out]);
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
      machine.load = undefined;
    }
    expect(output).toContain("Proved:");
    expect((await s.runs()).map((r) => r.lock)).toEqual([true, true]);
    expect(await readdir(folder)).toEqual([]);
  });

  it("takes over a lock that stays unchanged for 60 seconds, and proves", async () => {
    const clock = new FakeClock();
    const s = setup({ clock });
    await holdBy(s);
    const end = await run(s);
    expect(end.code).toBe(0);
    expect(clock.sleeps).toEqual(Array.from({ length: STALE_MS / POLL_MS }, () => POLL_MS));
    expect(s.lines).toEqual([WAITING, expect.stringContaining("Proved:")]);
    expect((await s.runs()).map((r) => r.lock)).toEqual([true, true]);
    await expectClean(s);
  });

  it("removes only the lock it saw: one another waiter made since then is put back", async () => {
    const s = setup();
    await holdBy(s, "stale");
    await utimes(s.lock, 5_000, 5_000);
    const seen = { token: "stale", mtimeMs: 5_000_000 };
    await unlink(s.lock);
    await writeFile(s.lock, "another waiter");
    const made = await stat(s.lock);
    await removeStale(s.lock, seen);
    expect(await readFile(s.lock, "utf8")).toBe("another waiter");
    const kept = await stat(s.lock);
    expect([kept.ino, kept.mtimeMs, kept.nlink]).toEqual([made.ino, made.mtimeMs, 1]);
    expect(await readdir(s.folder)).toEqual([TURN_FILE]);

    await holdBy(s, "stale");
    await utimes(s.lock, 5_000, 5_000);
    await removeStale(s.lock, seen);
    expect(await readdir(s.folder)).toEqual([]);
    // Another waiter removed it first: nothing to do.
    await removeStale(s.lock, seen);
  });

  it("leaves no moved lock behind when it cannot be put back", async () => {
    const s = setup();
    await holdBy(s, "another waiter");
    try {
      broken.link = "EACCES";
      await expect(removeStale(s.lock, { token: "stale", mtimeMs: 5_000_000 })).rejects.toThrow("EACCES: link refused");
    } finally {
      broken.link = undefined;
    }
    expect(await readdir(s.folder)).toEqual([]);
  });

  it("never takes over a lock whose modification time keeps changing, and goes on after 60 minutes", async () => {
    let at = 1_000;
    const clock: SteppedClock = new SteppedClock(async (poll) => {
      if (poll % 30 === 0) await utimes(s.lock, (at += 10), at);
    });
    const s: Setup = setup({ clock });
    // The token names no process: only the heartbeat tells that the holder lives.
    await holdBy(s, "no process at all");
    const end = await run(s);
    expect(end.code).toBe(0);
    expect(clock.sleeps).toHaveLength(TURN_WAIT_MS / POLL_MS);
    expect(s.lines).toEqual([WAITING, "Another klyro prove still runs on this machine after 60 minutes; going on beside it.", expect.stringContaining("Proved:")]);
    expect(await readFile(s.lock, "utf8")).toBe("no process at all");
    expect((await s.runs()).map((r) => r.turn)).toEqual(["held", "held"]);
  });

  it("moves its lock's modification time, and after a takeover leaves the new holder's file alone", async () => {
    const clock = new FakeClock();
    const s = setup({ clock });
    const turn = await takeTurn(s.queue, io(s));
    clock.advance(HEARTBEAT_MS);
    await s.beat();
    expect((await stat(s.lock)).mtimeMs).toBe(clock.now());

    await unlink(s.lock);
    await writeFile(s.lock, "the new holder");
    await utimes(s.lock, 5_000, 5_000);
    clock.advance(HEARTBEAT_MS);
    await s.beat();
    expect(s.beats.size).toBe(0);
    await turn?.release();
    expect(await readFile(s.lock, "utf8")).toBe("the new holder");
    expect((await stat(s.lock)).mtimeMs).toBe(5_000_000);
  });

  it("leaves the new holder's file when it is released before it saw the takeover", async () => {
    const s = setup();
    const turn = await takeTurn(s.queue, io(s));
    await unlink(s.lock);
    await writeFile(s.lock, "the new holder");
    await turn?.release();
    expect(await readFile(s.lock, "utf8")).toBe("the new holder");
  });

  it("gives the turn back when the proof is not proved, fails at the head, or throws", async () => {
    let s = setup({ env: { DO: "always-passes" } });
    expect((await run(s)).result?.outcome).toBe("not-proved");
    await expectClean(s);

    s = setup({ env: { DO: "head-fails" } });
    expect((await run(s)).result?.outcome).toBe("head-failed");
    expect(await s.runs()).toMatchObject([{ lock: true }]);
    await expectClean(s);

    s = setup();
    await expect(run(s, { spawn: () => {
      throw new Error("spawn broke");
    } })).rejects.toThrow("spawn broke");
    // A throw from the run itself leaves the journal, as it did before; this process is its pid.
    await rm(journal(), { force: true });
    await expectClean(s);
  });

  it.each([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const)("gives the turn back on %s during a run", async (signal, code) => {
    const { signals, send } = signaller();
    // The timeout's timer is set as the run starts, so the signal comes during the run.
    const after: After = (ms) => {
      if (ms !== KILL_GRACE_MS) setImmediate(() => send(signal));
      return () => undefined;
    };
    const s = setup({ env: { DO: "hang" }, deps: { signals, after } });
    expect((await run(s)).code).toBe(code);
    await expectClean(s);
  });

  it("runs without waiting, and leaves the path alone, when something else is at the lock's path", async () => {
    const target = join(root, "link-target");
    await writeFile(target, "untouched");
    await utimes(target, 5_000, 5_000);
    const plants: Record<string, (lock: string) => Promise<unknown>> = {
      fifo: async (lock) => execFileSync("mkfifo", [lock]),
      folder: (lock) => mkdir(lock),
      link: (lock) => symlink(target, lock),
      "dangling link": (lock) => symlink(join(root, "nowhere"), lock),
      "10 MiB file": (lock) => writeFile(lock, Buffer.alloc(10 * 1024 * 1024)),
    };
    for (const [name, plant] of Object.entries(plants)) {
      const clock = new FakeClock();
      const s = setup({ clock });
      await mkdir(s.folder, { mode: 0o700 });
      await plant(s.lock);
      const before = await lstat(s.lock);
      expect((await run(s)).code, name).toBe(0);
      expect(s.lines, name).toEqual([`Running without waiting for other proofs: ${s.lock} is not a lock file klyro prove made.`, expect.stringContaining("Proved:")]);
      expect(clock.sleeps, name).toEqual([]);
      expect((await s.runs()).map((r) => r.turn), name).toEqual(["held", "held"]);
      const after = await lstat(s.lock);
      expect([after.ino, after.mode, after.size, after.mtimeMs], name).toEqual([before.ino, before.mode, before.size, before.mtimeMs]);
    }
    expect(await readFile(target, "utf8")).toBe("untouched");
    expect((await stat(target)).mtimeMs).toBe(5_000_000);
    expect(await present(join(root, "nowhere"))).toBe(false);
  });

  it("runs without waiting, and changes no mode, when the queue folder cannot be used", async () => {
    const plants: Record<string, [(folder: string) => Promise<unknown>, RegExp]> = {
      link: [
        async (folder) => {
          await mkdir(`${folder}-target`, { mode: 0o755 });
          await symlink(`${folder}-target`, folder);
        },
        /is not a folder/,
      ],
      file: [(folder) => writeFile(folder, "x"), /is not a folder/],
      "not writable": [(folder) => mkdir(folder, { mode: 0o500 }), /permission denied/],
      "open to group": [(folder) => mkdir(folder).then(() => chmod(folder, 0o750)), /is open to other users/],
      "open to others": [(folder) => mkdir(folder).then(() => chmod(folder, 0o701)), /is open to other users/],
    };
    for (const [name, [plant, why]] of Object.entries(plants)) {
      const clock = new FakeClock();
      const s = setup({ clock });
      await plant(s.folder);
      const before = [(await lstat(s.folder)).mode, (await stat(s.folder)).mode];
      expect((await run(s)).code, name).toBe(0);
      expect(s.lines, name).toHaveLength(2);
      expect(s.lines[0], name).toMatch(/^Running without waiting for other proofs: /);
      expect(s.lines[0], name).toMatch(why);
      expect(clock.sleeps, name).toEqual([]);
      expect((await s.runs()).map((r) => r.turn), name).toEqual(["held", "held"]);
      expect([(await lstat(s.folder)).mode, (await stat(s.folder)).mode], name).toEqual(before);
      if (name === "link") expect(await readdir(`${s.folder}-target`)).toEqual([]);
    }
  });

  it("ends as usual when the queue folder is deleted during the reverted run", async () => {
    const s = setup({ env: { DO: "delete-queue" } });
    const end = await run(s);
    expect(end).toMatchObject({ code: 0, result: { outcome: "proved" } });
    expect(await present(s.folder)).toBe(false);
    await expectClean(s);
  });
});

describe("the load", () => {
  it("waits while the load is above 1.2 per core, says so once, then runs", async () => {
    const loads = [13, 13, 12.5, 11];
    const clock = new FakeClock();
    const s = setup({ clock, queue: { load: () => loads.shift() ?? 11 } });
    expect((await run(s)).code).toBe(0);
    expect(clock.sleeps).toEqual([POLL_MS, POLL_MS, POLL_MS]);
    expect(s.lines).toEqual(["The machine is busy: the load average is 13.00, above 12.00 (1.2 for each of 10 cores). Waiting up to 10 minutes for it to fall.", expect.stringContaining("Proved:")]);
  });

  it("does not wait for a load or a core count it cannot use", async () => {
    const boom = () => {
      throw new Error("boom");
    };
    const clock = new FakeClock();
    const s = setup({ clock });
    for (const bad of [() => 0, () => Number.NaN, () => undefined, () => Infinity, boom]) await waitForLoad({ ...s.queue, load: bad }, io(s));
    for (const bad of [() => 0, () => Number.NaN, boom]) await waitForLoad({ ...s.queue, load: () => 99, cores: bad }, io(s));
    expect(clock.sleeps).toEqual([]);
    expect(s.lines).toEqual([]);
  });

  it("goes on after 10 minutes of load, and counts no wait in the seconds or the timeout", async () => {
    const clock = new FakeClock();
    const timeouts: { ms: number; at: number }[] = [];
    const after: After = (ms) => {
      if (ms !== KILL_GRACE_MS) {
        timeouts.push({ ms, at: clock.now() });
        // The run takes almost the whole 10 minutes of its timeout.
        clock.advance(599_000);
      }
      return () => undefined;
    };
    const s = setup({ clock, deps: { after }, queue: { load: () => 20 } });
    const began = clock.now();
    const end = await run(s);
    expect(end.code).toBe(0);
    expect(s.lines.filter((l) => l === "The load average is still 20.00 after 10 minutes; going on.")).toHaveLength(2);
    // Each timer starts with its run, after the wait before it.
    expect(timeouts).toEqual([
      { ms: 600_000, at: began + LOAD_WAIT_MS },
      { ms: 600_000, at: began + 2 * LOAD_WAIT_MS + 599_000 },
    ]);
    expect(end.result?.runs).toEqual({ head: { code: 0, timedOut: false, seconds: 599 }, reverted: { code: 1, timedOut: false, seconds: 599 } });
  });

  it("holds the PR's files in the second wait, and refuses a file made at a reverted path during it", async () => {
    // The first wait sees a calm machine; the second a busy one.
    let reads = 0;
    let during = "";
    const clock = new SteppedClock(async () => {
      during = await readFile(join(repo, "src/a.txt"), "utf8");
      await writeFile(join(repo, "src/gone.gen"), "made while waiting\n");
    });
    const s = setup({ clock, queue: { load: () => (++reads === 2 ? 20 : 1) } });
    await expect(run(s)).rejects.toThrow("src/gone.gen is on disk but not tracked at HEAD");
    expect(during).toBe("new\n");
    expect(await s.runs()).toHaveLength(1);
    expect(await readFile(join(repo, "src/gone.gen"), "utf8")).toBe("made while waiting\n");
    await unlink(join(repo, "src/gone.gen"));
    await expectClean(s);
  });
});

describe("around the waits", () => {
  it("ends with an error when HEAD moved or a file changed during a wait before the head run", async () => {
    const head = await git(repo, "rev-parse", "HEAD");
    const changes: [() => Promise<unknown>, RegExp][] = [
      [() => git(repo, "commit", "-q", "--allow-empty", "-m", "moved"), /^HEAD moved from [0-9a-f]{7} to [0-9a-f]{7} while klyro prove waited, so nothing was run/],
      [() => writeFile(join(repo, "src/a.txt"), "edited\n"), /^the worktree changed \(src\/a\.txt\) while klyro prove waited/],
    ];
    for (const wait of ["turn", "load"]) {
      for (const [change, message] of changes) {
        const clock = new SteppedClock(async (poll) => {
          if (poll === 1) await change();
        });
        let reads = 0;
        const s = setup({ clock, queue: { load: () => (wait === "load" && ++reads === 1 ? 20 : 1) } });
        if (wait === "turn") await holdBy(s);
        await expect(run(s), wait).rejects.toThrow(message);
        expect(await s.runs(), wait).toEqual([]);
        await git(repo, "reset", "-q", "--hard", head);
        await expectClean(s);
      }
    }
  });

  it.each([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const)("ends at the next poll on %s during each wait", async (signal, code) => {
    for (const wait of ["turn", "first load", "second load"]) {
      const { signals, send } = signaller();
      const clock = new SteppedClock((poll) => {
        if (poll === 3) send(signal);
      });
      let reads = 0;
      const load = () => {
        reads += 1;
        if (wait === "first load") return 20;
        return wait === "second load" && reads > 1 ? 20 : 1;
      };
      const s = setup({ clock, deps: { signals }, queue: { load } });
      if (wait === "turn") await holdBy(s);
      expect((await run(s)).code, wait).toBe(code);
      expect(clock.sleeps, wait).toHaveLength(3);
      expect(s.lines.at(-1), wait).toBe(`Interrupted by ${signal} while waiting; nothing was reverted.`);
      expect(await s.runs(), wait).toHaveLength(wait === "second load" ? 1 : 0);
      // The other holder's lock is not this proof's to remove.
      if (wait === "turn") {
        expect(await readFile(s.lock, "utf8")).toBe("someone");
        await unlink(s.lock);
      }
      await expectClean(s);
    }
  });

  it("keeps an ignored file made during a wait that a signal ends", async () => {
    const { signals, send } = signaller();
    const clock = new SteppedClock(async () => {
      await writeFile(join(repo, "src/gone.gen"), "mine\n");
      send("SIGTERM");
    });
    const s = setup({ clock, deps: { signals }, queue: { load: () => 20 } });
    expect((await run(s)).code).toBe(143);
    expect(await readFile(join(repo, "src/gone.gen"), "utf8")).toBe("mine\n");
    await unlink(join(repo, "src/gone.gen"));
  });

  it("takes no turn and waits for nothing when the proof is skipped, invalid, refused or a restore", async () => {
    const clock = new FakeClock();
    const s = setup({ clock, queue: { load: () => 99 } });
    expect((await prove({ dir: repo, restore: true }, s.deps)).code).toBe(0);

    await writeFile(join(repo, "loose.txt"), "x");
    await expect(run(s)).rejects.toThrow("loose.txt");
    await unlink(join(repo, "loose.txt"));

    await writeFile(join(repo, "src/gone.gen"), "ignored\n");
    await expect(run(s)).rejects.toThrow("src/gone.gen is on disk");
    await unlink(join(repo, "src/gone.gen"));

    // A base equal to the head changes no test file: skipped.
    await git(repo, "update-ref", "refs/remotes/origin/same", "HEAD");
    expect((await prove({ dir: repo, base: "origin/same", out: s.out }, s.deps)).result?.outcome).toBe("skipped");

    const broken = join(root, "broken");
    await mkdir(join(broken, ".klyro"), { recursive: true });
    await writeFile(join(broken, ".klyro", "proof.json"), "{ broken");
    await git(broken, "init", "-q", "-b", "main");
    await git(broken, "add", "-A");
    await git(broken, "commit", "-qm", "base");
    await git(broken, "update-ref", "refs/remotes/origin/main", "HEAD");
    expect((await prove({ dir: broken, base: "origin/main", out: s.out }, s.deps)).result?.outcome).toBe("invalid");

    expect(clock.sleeps).toEqual([]);
    expect(await present(s.folder)).toBe(false);
  });

  it("neither waits nor takes the turn inside another proof, and passes the variable on", async () => {
    const clock = new FakeClock();
    const s = setup({ clock, env: { [TURN_ENV]: "held" }, queue: { load: () => 99 } });
    expect((await run(s)).code).toBe(0);
    expect(clock.sleeps).toEqual([]);
    expect(await present(s.folder)).toBe(false);
    expect(await s.runs()).toMatchObject([{ turn: "held", lock: false }, { turn: "held", lock: false }]);
  });

  it("takes a turn that comes free, also when the whole folder went away", async () => {
    const clock: SteppedClock = new SteppedClock(async (poll) => {
      if (poll === 2) await rename(s.folder, `${s.folder}-gone`);
    });
    const s: Setup = setup({ clock });
    await holdBy(s);
    const turn = await takeTurn(s.queue, io(s));
    expect(clock.sleeps).toHaveLength(2);
    expect(turn).toBeDefined();
    await turn?.release();
    expect(await present(s.lock)).toBe(false);
  });
});
