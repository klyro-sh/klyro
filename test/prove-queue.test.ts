import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemErrorMessage } from "node:util";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { After, Clock } from "../src/clock.js";
import { buildProgram } from "../src/cli.js";
import { runProcess } from "../src/exec.js";
import { COULD_NOT_PROVE, JOURNAL_NAME, KILL_GRACE_MS, type OnSignals, prove, type ProveDeps } from "../src/quality/proof.js";
import { HEARTBEAT_MS, judgeLock, LOAD_WAIT_MS, POLL_MS, type ProveQueue, realProveQueue, removeStale, STALE_MS, takeTurn, teller, type Turn, TURN_ENV, TURN_FILE, TURN_HELD, TURN_WAIT_MS, waitForLoad } from "../src/quality/prove-queue.js";
import { FakeClock, tempPaths } from "./helpers.js";

/** The 1-minute load average the machine's own queue reads, or undefined for the real one. */
const machine = vi.hoisted(() => ({ load: undefined as number | undefined }));
vi.mock("node:os", async (importOriginal) => {
  const os = await importOriginal<typeof import("node:os")>();
  return { ...os, loadavg: () => (machine.load === undefined ? os.loadavg() : [machine.load, machine.load, machine.load]) };
});

/** What the real timer does instead, for a proof the command starts, or undefined for the real one. */
const timer = vi.hoisted(() => ({ after: undefined as After | undefined }));
vi.mock("../src/clock.js", async (importOriginal) => {
  const clock = await importOriginal<typeof import("../src/clock.js")>();
  const realAfter: After = (ms, fn) => (timer.after ?? clock.realAfter)(ms, fn);
  return { ...clock, realAfter };
});

/** The error the next link back fails with, or undefined for the real link, and what runs right before a file is made or moved. */
const broken = vi.hoisted(() => ({
  link: undefined as string | undefined,
  beforeOpen: undefined as ((path: string) => Promise<void>) | undefined,
  beforeRename: undefined as ((path: string) => Promise<void>) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const link: typeof fs.link = async (from, to) => {
    if (broken.link !== undefined) throw Object.assign(new Error(`${broken.link}: link refused`), { code: broken.link });
    await fs.link(from, to);
  };
  const open: typeof fs.open = async (path, flags, mode) => {
    if (flags === "wx") await broken.beforeOpen?.(String(path));
    return fs.open(path, flags, mode);
  };
  const rename: typeof fs.rename = async (from, to) => {
    await broken.beforeRename?.(String(from));
    await fs.rename(from, to);
  };
  return { ...fs, link, open, rename };
});

// The suite itself may run inside a proof, which sets this for its test command.
const { [TURN_ENV]: _held, ...cleanEnv } = process.env;
const env: NodeJS.ProcessEnv = { ...cleanEnv, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const SRC = join(import.meta.dirname, "..", "src");

let root = "";
/** The repo every test copies: a test cut off at its time limit leaves its journal behind, which would fail each later test on the same repo. */
let template = "";
let repo = "";
/** The child of the real-process test as plain JavaScript: Node's own type stripping refuses some of src/. */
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
const CHECK = `import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
const a = readFileSync("src/a.txt", "utf8").trim();
appendFileSync(process.env.LOG, JSON.stringify({ a, turn: process.env.KLYRO_PROVE_TURN, lock: existsSync(process.env.LOCK), at: Date.now() }) + "\\n");
if (process.env.DO === "delete-queue" && a === "old") rmSync(process.env.QUEUE, { recursive: true });
if (process.env.DO === "head-fails") process.exit(1);
if (process.env.DO === "always-passes") process.exit(0);
if (process.env.DO === "edit") appendFileSync("check.mjs", "// edited\\n");
if (process.env.DO === "litter") appendFileSync("litter.txt", "x");
if (process.env.DO === "block") {
  rmSync("src/a.txt");
  mkdirSync("src/a.txt");
  appendFileSync("src/a.txt/in-the-way", "x");
}
if (["hang", "edit", "litter", "block"].includes(process.env.DO)) {
  console.log("hanging");
  setInterval(() => {}, 1000);
} else process.exit(a === "new" ? 0 : 1);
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

/** A promise the test resolves itself. */
function gate(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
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
  expect(await readdir(s.folder).catch(() => [])).toEqual([]);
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
const waiting = (ahead: number) => `Waiting for another klyro prove on this machine to end: ${ahead} ahead.`;
const BESIDE = "Another klyro prove has held the turn for 60 minutes; going on beside it.";

describe("the turn", () => {
  it("runs three real proofs one after the other, in the order they joined the line", async () => {
    const folder = join(root, "shared-queue");
    const script = join(root, "prove-child.ts");
    await writeFile(
      script,
      `import { runProcess } from ${JSON.stringify(join(SRC, "exec.ts"))};
import { prove } from ${JSON.stringify(join(SRC, "quality/proof.ts"))};
import { realProveQueue } from ${JSON.stringify(join(SRC, "quality/prove-queue.ts"))};
const [dir = "", folder = "", before = ""] = process.argv.slice(2);
// The test sends "go" once the last proof waits, and "free" each time one ended: no process polls or sleeps.
const go = Promise.withResolvers<void>();
const frees = Array.from({ length: Number(before) }, () => Promise.withResolvers<void>());
let freed = 0;
process.on("message", (name) => (name === "go" ? go.resolve() : frees[freed++]?.resolve()));
const real = realProveQueue();
let hearts = 0;
let sleeps = 0;
const queue = {
  ...real,
  folder,
  load: () => 0,
  every: (ms: number, fn: () => Promise<void>) => {
    // The first heartbeat is the place in the line, the second the lock.
    if (++hearts === 2) process.send?.("holds");
    return real.every(ms, fn);
  },
  clock: {
    now: () => Date.now(),
    sleep: async () => {
      const free = frees[sleeps++];
      if (free === undefined) throw new Error("the turn was not free when the proofs before this one ended");
      await free.promise;
    },
  },
};
const run: typeof runProcess = async (...args) => {
  if (hearts === 2) await go.promise;
  return runProcess(...args);
};
const end = await prove({ dir, base: "origin/main", out: dir + ".json" }, { run, env: process.env, queue, out: (line) => console.log(line) });
process.exitCode = end.code;
process.disconnect();
`,
    );
    const entry = await bundle("prove-child", script);
    const children: ChildProcess[] = [];
    const tell = (name: string) => children.filter((c) => c.connected).forEach((c) => c.send(name));
    const ends: Promise<{ code: number | null; output: string; log: string; result: string }>[] = [];
    // The first holds the turn, and runs nothing until the last said that it waits, so the three always overlap.
    for (const [before, name] of ["one", "two", "three"].entries()) {
      const dir = join(root, name);
      await makeRepo(dir);
      const log = join(root, `${name}.log`);
      const joined = gate();
      const child = spawn(process.execPath, [entry, dir, folder, String(before)], { env: { ...env, LOG: log, LOCK: join(folder, TURN_FILE) }, stdio: ["ignore", "pipe", "inherit", "ipc"] });
      children.push(child);
      let output = "";
      child.on("message", () => joined.resolve());
      child.stdout?.on("data", (d: Buffer) => {
        output += d.toString();
        if (output.includes("Waiting")) joined.resolve();
      });
      ends.push(
        new Promise((resolve) => {
          child.on("close", (code) => {
            joined.resolve();
            tell("free");
            resolve({ code, output, log, result: `${dir}.json` });
          });
        }),
      );
      await joined.promise;
    }
    tell("go");
    const all = await Promise.all(ends);
    expect(all.map((e) => e.code), all.map((e) => e.output).join("\n")).toEqual([0, 0, 0]);
    let ended = 0;
    for (const e of all) {
      const [first] = (await readFile(e.log, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { at: number });
      expect(first?.at).toBeGreaterThanOrEqual(Math.floor(ended));
      // Written as the last step before the turn is given back.
      ended = (await stat(e.result)).mtimeMs;
    }
    expect(all.map((e) => e.output.split("\n").filter((l) => l.startsWith("Waiting")))).toEqual([[], [waiting(1)], [waiting(2)]]);
    expect(await readdir(folder)).toEqual([]);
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
    expect(s.lines).toEqual([waiting(1), "Its turn came after 1 minute.", expect.stringContaining("Proved:")]);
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

  it("takes over a lock whose modification time keeps changing only after 60 minutes, and goes on", async () => {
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
    expect(s.lines).toEqual([waiting(1), BESIDE, expect.stringContaining("Proved:")]);
    expect(await s.runs()).toMatchObject([{ turn: "held", lock: true }, { turn: "held", lock: true }]);
    await expectClean(s);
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

/** A proof that waits in a shared line; it polls only when the test wakes it. */
interface Waiter {
  readonly lines: string[];
  /** Its running heartbeats; an owner that died is one whose set the test clears. */
  readonly beats: Set<() => Promise<void>>;
  /** Its file in the line, or undefined when it has none. */
  readonly file: () => Promise<string | undefined>;
  done: boolean;
  turn: Turn | undefined;
  interrupted: boolean;
  /** Lets it poll once, and waits until it sleeps again or ended. */
  poll: () => Promise<void>;
  /** The error its next sleep throws. */
  broken?: Error;
}

const lines = new Set<Line>();
afterEach(async () => {
  for (const line of lines) await line.end();
  lines.clear();
});

/** Several proofs on one folder and one clock, which moves once per round and not once per proof. */
class Line {
  now = Date.UTC(2026, 11, 10, 12, 0, 0);
  readonly folder = join(root, `line-${++n}`);
  readonly lock = join(this.folder, TURN_FILE);
  readonly waiters: Waiter[] = [];
  /** Runs at every read of the clock, before it. */
  onNow: () => void = () => undefined;
  private beaten = this.now;

  constructor() {
    lines.add(this);
  }

  /** Ends every proof, so that none keeps a file open. */
  async end(): Promise<void> {
    for (const w of this.waiters) {
      w.interrupted = true;
      await w.poll();
      await w.turn?.release();
    }
  }

  /** Starts a proof and waits for its first poll to end. */
  async join(): Promise<Waiter> {
    const before = new Set(await this.places());
    const beats = new Set<() => Promise<void>>();
    let idle = gate();
    let wake: () => void = () => undefined;
    const w: Waiter = {
      lines: [],
      beats,
      file: async () => (await this.places()).find((name) => !before.has(name)),
      done: false,
      turn: undefined,
      interrupted: false,
      poll: async () => {
        if (w.done) return;
        idle = gate();
        wake();
        await idle.promise;
      },
    };
    const queue: ProveQueue = {
      folder: this.folder,
      load: () => 0,
      cores: () => 10,
      clock: {
        now: () => {
          this.onNow();
          return this.now;
        },
        sleep: async (ms) => {
          expect(ms).toBe(POLL_MS);
          if (w.broken !== undefined) throw w.broken;
          const woken = gate();
          wake = woken.resolve;
          idle.resolve();
          await woken.promise;
        },
      },
      every: (ms, fn) => {
        expect(ms).toBe(HEARTBEAT_MS);
        beats.add(fn);
        return () => beats.delete(fn);
      },
    };
    this.waiters.push(w);
    void takeTurn(queue, { say: (l) => void w.lines.push(l), interrupted: () => w.interrupted }).then((turn) => {
      w.turn = turn;
      w.done = true;
      idle.resolve();
    });
    await idle.promise;
    return w;
  }

  async places(): Promise<string[]> {
    return (await readdir(this.folder).catch(() => [])).filter((name) => name.startsWith("wait-")).sort();
  }

  /** The heartbeats of everyone who lives, without a poll. */
  async beat(): Promise<void> {
    this.beaten = this.now;
    for (const w of this.waiters) await Promise.all([...w.beats].map((fn) => fn()));
  }

  /** Moves the clock once, fires the heartbeats when they are due, and lets the waiters poll in the order given. */
  async round(ms = POLL_MS, order: readonly Waiter[] = this.waiters): Promise<void> {
    this.now += ms;
    if (this.now - this.beaten >= HEARTBEAT_MS) await this.beat();
    for (const w of order) await w.poll();
  }

  /** Rounds of `step` until `ms` have passed, with `each` before every one. */
  async pass(ms: number, step = POLL_MS, each: () => unknown = () => undefined): Promise<void> {
    for (let at = 0; at < ms; at += step) {
      await each();
      await this.round(step);
    }
  }

  /** Puts a file with a valid name in the line, which came `ms` before now. */
  async plant(ms: number, make: (path: string) => Promise<unknown> = (path) => writeFile(path, "planted")): Promise<string> {
    await mkdir(this.folder, { mode: 0o700, recursive: true });
    const path = join(this.folder, `wait-${this.now - ms}-00000000-0000-4000-8000-${String(++this.planted).padStart(12, "0")}`);
    await make(path);
    return path;
  }
  private planted = 0;
}

const MINUTE = 60_000;
/** Long waits poll this far apart, still less than the 30 seconds that count as a machine that slept. */
const COARSE = 20_000;
const held = (...ws: Waiter[]) => ws.map((w) => w.turn !== undefined);

describe("the line", () => {
  it("serves three waiters in the order they came, whichever polls first", async () => {
    const line = new Line();
    const holder = await line.join();
    const waiters: Waiter[] = [];
    for (let i = 0; i < 3; i++) {
      line.now += 1;
      waiters.push(await line.join());
    }
    const [a, b, c] = waiters as [Waiter, Waiter, Waiter];
    expect(held(holder, a, b, c)).toEqual([true, false, false, false]);
    await holder.turn?.release();
    await line.round(POLL_MS, [c, b, a]);
    expect(held(a, b, c)).toEqual([true, false, false]);
    await line.round(POLL_MS, [c, b]);
    expect(held(b, c)).toEqual([false, false]);
    await a.turn?.release();
    await line.round(POLL_MS, [c, b]);
    expect(held(b, c)).toEqual([true, false]);
    await b.turn?.release();
    await line.round(POLL_MS, [c]);
    expect(held(c)).toEqual([true]);
    await c.turn?.release();
    expect(await readdir(line.folder)).toEqual([]);
  });

  it("serves two that came in the same millisecond in the order of their names, never together", async () => {
    const line = new Line();
    const holder = await line.join();
    const two = [await line.join(), await line.join()];
    const names = await Promise.all(two.map((w) => w.file()));
    const [first, second] = ((names[0] ?? "") < (names[1] ?? "") ? two : two.toReversed()) as [Waiter, Waiter];
    await holder.turn?.release();
    await line.round(POLL_MS, [second, first]);
    expect(held(first, second)).toEqual([true, false]);
    await line.pass(5_000);
    expect(held(second)).toEqual([false]);
    await first.turn?.release();
    await line.round();
    expect(held(second)).toEqual([true]);
  });

  it("passes over a waiter whose file stood still for 60 seconds, and removes the file", async () => {
    const line = new Line();
    const dead = await line.plant(5_000);
    const w = await line.join();
    await line.pass(STALE_MS - POLL_MS);
    expect([held(w), await present(dead)]).toEqual([[false], true]);
    await line.round();
    expect([held(w), await present(dead)]).toEqual([[true], false]);
    expect(w.lines).toEqual([waiting(1), "Its turn came after 1 minute."]);
  });

  it("passes a file that beats and never takes the turn after 60 seconds with no lock, one waiter at a time", async () => {
    const line = new Line();
    const holder = await line.join();
    const front = await line.plant(5_000);
    const beat = () => utimes(front, line.now / 1000, line.now / 1000);
    const a = await line.join();
    line.now += 1;
    const b = await line.join();
    // One lock for a while first: the 60 seconds count only while there is none.
    await line.pass(2 * MINUTE, POLL_MS, beat);
    await holder.turn?.release();
    await line.pass(STALE_MS, POLL_MS, beat);
    expect(held(a, b)).toEqual([false, false]);
    await line.round();
    expect(held(a, b)).toEqual([true, false]);
    await line.pass(3 * MINUTE, POLL_MS, beat);
    expect(held(b)).toEqual([false]);
    await a.turn?.release();
    await line.pass(STALE_MS, POLL_MS, beat);
    expect(held(b)).toEqual([false]);
    await line.round();
    expect([held(b), await present(front)]).toEqual([[true], true]);
  });

  it("takes over a lock held for 60 minutes only after 61 behind a file that beats and never does", async () => {
    const line = new Line();
    await line.join();
    const front = await line.plant(5_000);
    const beat = () => utimes(front, line.now / 1000, line.now / 1000);
    const w = await line.join();
    await line.pass(61 * MINUTE - COARSE, COARSE, beat);
    expect(held(w)).toEqual([false]);
    await line.round(COARSE);
    expect([held(w), w.lines]).toEqual([[true], [waiting(2), BESIDE]]);
  });

  it("makes its own file again under the same name when it is gone, and keeps its place", async () => {
    const line = new Line();
    const holder = await line.join();
    const a = await line.join();
    line.now += 1;
    const b = await line.join();
    const file = join(line.folder, (await a.file()) ?? "");
    await unlink(file);
    // Only the poll makes it: the heartbeat goes on and leaves the path empty.
    line.now += HEARTBEAT_MS;
    await line.beat();
    expect([await present(file), a.beats.size]).toEqual([false, 1]);
    await a.poll();
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    // The new file is the one that beats now, so nobody passes it.
    line.now += HEARTBEAT_MS;
    await line.beat();
    expect((await stat(file)).mtimeMs).toBe(line.now);
    await line.pass(2 * MINUTE);
    await holder.turn?.release();
    await line.round(POLL_MS, [b, a]);
    expect(held(a, b)).toEqual([true, false]);
  });

  it("stays in the line and keeps beating when its file is moved aside and linked back", async () => {
    const line = new Line();
    const holder = await line.join();
    const a = await line.join();
    line.now += 1;
    const b = await line.join();
    const file = join(line.folder, (await a.file()) ?? "");
    const aside = `${file}.aside`;
    const goesOn = async () => {
      line.now += HEARTBEAT_MS;
      await line.beat();
      expect((await stat(file)).mtimeMs).toBe(line.now);
      expect(held(a, b)).toEqual([false, false]);
    };
    // Between two polls, with a beat while it is away.
    await rename(file, aside);
    line.now += HEARTBEAT_MS;
    await line.beat();
    await rename(aside, file);
    await line.round();
    await goesOn();

    // Put back between the read that finds no file and the attempt to make it, which then meets EEXIST.
    const { ino } = await stat(file);
    await rename(file, aside);
    broken.beforeOpen = async (path) => {
      if (path !== file) return;
      broken.beforeOpen = undefined;
      await rename(aside, file);
    };
    try {
      await a.poll();
      expect(broken.beforeOpen).toBeUndefined();
    } finally {
      broken.beforeOpen = undefined;
    }
    expect((await stat(file)).ino).toBe(ino);
    await goesOn();
    await line.pass(2 * MINUTE);
    await holder.turn?.release();
    await line.round(POLL_MS, [b, a]);
    expect(held(a, b)).toEqual([true, false]);
  });

  it("waits for hours while the lock changes hands, and takes it over once one token stays for 60 minutes", async () => {
    const line = new Line();
    await mkdir(line.folder, { mode: 0o700 });
    let token = 0;
    const next = () => writeFile(line.lock, `holder ${++token}`);
    await next();
    const w = await line.join();
    const beat = () => utimes(line.lock, line.now / 1000, line.now / 1000);
    for (let i = 0; i < 9; i++) {
      await line.pass(20 * MINUTE, COARSE, beat);
      await next();
    }
    expect(held(w)).toEqual([false]);
    await line.pass(60 * MINUTE, COARSE, beat);
    // The first poll that saw the last token came one step after it was written.
    expect([held(w), await readFile(line.lock, "utf8")]).toEqual([[false], "holder 10"]);
    await beat();
    await line.round(COARSE);
    expect([held(w), w.lines]).toEqual([[true], [waiting(1), BESIDE]]);
  });

  it("lets one more proof go beside a holder in each 60 minutes, and the next at once when the lock comes free", async () => {
    const line = new Line();
    const holder = await line.join();
    const [a, b, c] = [await line.join(), (line.now += 1, await line.join()), (line.now += 1, await line.join())];
    await line.pass(60 * MINUTE - COARSE, COARSE);
    expect(held(a, b, c)).toEqual([false, false, false]);
    // The holder beats between the last read and the takeover: its token still says that it kept the lock.
    let reads = 0;
    broken.beforeRename = async (path) => {
      if (path !== line.lock) return;
      reads += 1;
      await utimes(line.lock, line.now / 1000 + reads, line.now / 1000 + reads);
    };
    try {
      await line.round(COARSE);
    } finally {
      broken.beforeRename = undefined;
    }
    expect([reads, held(a, b, c)]).toEqual([1, [true, false, false]]);
    expect(a.lines).toEqual([waiting(1), BESIDE]);
    const token = await readFile(line.lock, "utf8");
    expect(token).not.toBe("");

    // The first holder's end leaves the new lock alone, also before it saw the takeover.
    await holder.turn?.release();
    expect(await readFile(line.lock, "utf8")).toBe(token);
    await line.pass(60 * MINUTE - COARSE, COARSE);
    expect(held(b, c)).toEqual([false, false]);
    await line.round(COARSE);
    expect(held(b, c)).toEqual([true, false]);
    expect(b.lines.at(-1)).toBe(BESIDE);

    // The one that was taken over notices at its next beat, and leaves the file alone.
    await line.beat();
    expect(a.beats.size).toBe(0);
    await b.turn?.release();
    await line.round();
    expect(held(c)).toEqual([true]);
    expect(c.lines.at(-1)).toBe("Its turn came after 120 minutes.");
  });

  it("keeps a holder beating when its lock is away for one beat, and stops it after two", async () => {
    const line = new Line();
    const holder = await line.join();
    const beat = async () => {
      line.now += HEARTBEAT_MS;
      await line.beat();
    };
    for (let i = 0; i < 2; i++) {
      await rename(line.lock, `${line.lock}.aside`);
      await beat();
      await rename(`${line.lock}.aside`, line.lock);
      await beat();
      expect([holder.beats.size, (await stat(line.lock)).mtimeMs]).toEqual([1, line.now]);
    }
    await unlink(line.lock);
    await beat();
    await beat();
    expect(holder.beats.size).toBe(0);
  });

  it("removes and takes over nothing right after the machine slept, between two polls or within one", async () => {
    for (const within of [false, true]) {
      const line = new Line();
      await mkdir(line.folder, { mode: 0o700 });
      await writeFile(line.lock, "holder");
      const front = await line.plant(5_000);
      const inodes = async () => [(await stat(line.lock)).ino, (await stat(front)).ino];
      const before = await inodes();
      const w = await line.join();
      await line.pass(STALE_MS - POLL_MS);
      if (within) {
        // The clock jumps after the read that begins the poll in which both files would count as dead.
        let reads = 0;
        line.onNow = () => {
          if (++reads === 2) line.now += 10 * MINUTE;
        };
        // No heartbeat in this round, so that the waiter's own reads are the ones counted.
        line.now += POLL_MS;
        await w.poll();
        expect(reads).toBeGreaterThanOrEqual(2);
        line.onNow = () => undefined;
      } else await line.round(10 * MINUTE);
      expect(await inodes()).toEqual(before);
      // Their owners get 60 seconds to touch them.
      await line.pass(STALE_MS - 2 * POLL_MS);
      for (const file of [line.lock, front]) await utimes(file, line.now / 1000, line.now / 1000);
      await line.pass(STALE_MS - POLL_MS);
      expect([await inodes(), held(w)]).toEqual([before, [false]]);
    }
  });

  it("does not count a sleep of the machine towards the 60 minutes, between two polls or within one", async () => {
    for (const within of [false, true]) {
      const line = new Line();
      await line.join();
      const token = await readFile(line.lock, "utf8");
      const w = await line.join();
      await line.pass(60 * MINUTE - COARSE, COARSE);
      if (within) {
        let reads = 0;
        line.onNow = () => {
          if (++reads === 2) line.now += 10 * MINUTE;
        };
        // No heartbeat in this round, so that the waiter's own reads are the ones counted.
        line.now += COARSE;
        await w.poll();
        line.onNow = () => undefined;
      } else await line.round(10 * MINUTE);
      await line.pass(59 * MINUTE, COARSE);
      expect([held(w), await readFile(line.lock, "utf8")]).toEqual([[false], token]);
      await line.pass(2 * MINUTE, COARSE);
      expect(held(w)).toEqual([true]);
    }
  });

  it("still takes over a dead lock 60 seconds after the clock was set back by 2 hours", async () => {
    const line = new Line();
    await mkdir(line.folder, { mode: 0o700 });
    await writeFile(line.lock, "dead");
    const w = await line.join();
    await line.pass(30_000);
    await line.round(-120 * MINUTE);
    await line.pass(STALE_MS - POLL_MS);
    expect(held(w)).toEqual([false]);
    await line.round();
    expect(held(w)).toEqual([true]);
  });

  it("says how many are ahead, again when that changed, at most once in 5 minutes", async () => {
    const line = new Line();
    const holder = await line.join();
    const [a, b, w] = [await line.join(), (line.now += 1, await line.join()), (line.now += 1, await line.join())];
    expect(w.lines).toEqual([waiting(3)]);
    await holder.turn?.release();
    await line.round();
    await a.turn?.release();
    await line.round();
    expect(held(a, b, w)).toEqual([true, true, false]);
    await line.pass(5 * MINUTE - 3 * POLL_MS);
    expect(w.lines).toEqual([waiting(3)]);
    await line.round();
    expect(w.lines).toEqual([waiting(3), waiting(1)]);
    await line.pass(6 * MINUTE);
    expect(w.lines).toEqual([waiting(3), waiting(1)]);
  });

  it("says one line in 5 minutes for a number that changes every second, and none when it is back at the last one said", async () => {
    const line = new Line();
    await line.join();
    const w = await line.join();
    const came = line.now;
    let front: string | undefined;
    const flip = async () => {
      if (front === undefined) front = await line.plant(line.now - came + 5_000);
      else {
        await unlink(front);
        front = undefined;
      }
    };
    await line.pass(5 * MINUTE - POLL_MS, POLL_MS, flip);
    expect([front === undefined, w.lines]).toEqual([false, [waiting(1)]]);
    // Back at 1 when the 5 minutes end.
    await flip();
    await line.pass(10_000);
    expect(w.lines).toEqual([waiting(1)]);
    await flip();
    await line.round();
    expect(w.lines).toEqual([waiting(1), waiting(2)]);
  });

  it("says nothing with 0 ahead, when the lock goes away before the count", async () => {
    const line = new Line();
    await mkdir(line.folder, { mode: 0o700 });
    // The attempt to make the lock meets one that is gone right after.
    broken.beforeOpen = async (path) => {
      if (path === line.lock) await writeFile(line.lock, "short");
    };
    let w: Waiter;
    try {
      w = await line.join();
    } finally {
      broken.beforeOpen = undefined;
    }
    await unlink(line.lock);
    expect([held(w), w.lines]).toEqual([[false], []]);
    await line.round();
    expect([held(w), w.lines]).toEqual([[true], []]);
  });

  it("says how long it waited, in whole minutes and only from 1 minute", async () => {
    for (const [ms, lines] of [[90_000, [waiting(1), "Its turn came after 1 minute."]], [150_000, [waiting(1), "Its turn came after 2 minutes."]], [3_000, [waiting(1)]]] as const) {
      const line = new Line();
      const holder = await line.join();
      const w = await line.join();
      await line.pass(ms - POLL_MS);
      await holder.turn?.release();
      await line.round();
      expect([held(w), w.lines]).toEqual([[true], lines]);
    }
  });

  it("leaves no file in the line after a turn, a signal, a problem or a throw", async () => {
    const line = new Line();
    const holder = await line.join();
    expect(await line.places()).toEqual([]);

    const stopped = await line.join();
    expect(await line.places()).toHaveLength(1);
    stopped.interrupted = true;
    await line.round();
    expect([stopped.done, stopped.turn, stopped.beats.size, await line.places()]).toEqual([true, undefined, 0, []]);

    const threw = await line.join();
    threw.broken = new Error("the clock broke");
    await line.round();
    expect([threw.done, threw.lines.at(-1), await line.places()]).toEqual([true, "Running without waiting for other proofs: the clock broke.", []]);

    await holder.turn?.release();
    await mkdir(line.lock);
    const without = await line.join();
    expect([without.done, without.turn, without.beats.size, await line.places()]).toEqual([true, undefined, 0, []]);
  });

  it("ignores and leaves alone what is no waiter's file, and lets no proof run early for it", async () => {
    const line = new Line();
    const target = join(root, `target-${n}`);
    await writeFile(target, "untouched");
    const plants = [
      await line.plant(5_000, (path) => mkdir(path)),
      await line.plant(5_000, (path) => symlink(target, path)),
      await line.plant(5_000, async (path) => execFileSync("mkfifo", [path])),
      await line.plant(5_000, (path) => writeFile(path, Buffer.alloc(2048))),
      await line.plant(5_000, async (path) => {
        await writeFile(path, "unreadable");
        await chmod(path, 0o000);
      }),
      join(line.folder, "wait-1-x"),
    ];
    await writeFile(plants.at(-1) ?? "", "x");
    const shape = async () =>
      Promise.all(
        plants.map(async (path) => {
          const info = await lstat(path);
          return [info.ino, info.mode, info.size, info.mtimeMs];
        }),
      );
    const before = await shape();
    const holder = await line.join();
    expect(held(holder)).toEqual([true]);
    const a = await line.join();
    line.now += 1;
    const b = await line.join();
    expect([a.lines, b.lines]).toEqual([[waiting(1)], [waiting(2)]]);
    await line.pass(2 * MINUTE);
    expect(held(a, b)).toEqual([false, false]);
    await holder.turn?.release();
    await line.round(POLL_MS, [b, a]);
    expect(held(a, b)).toEqual([true, false]);
    expect(await shape()).toEqual(before);
    expect(await readFile(target, "utf8")).toBe("untouched");
  });

  it("goes on without a turn when its own file cannot be made or another has its name, and never prints the name", async () => {
    const line = new Line();
    broken.beforeOpen = async (path) => {
      if (path.includes("wait-")) throw Object.assign(new Error(`'${path}' met EDQUOT`), { code: "EDQUOT", errno: -constants.errno.EDQUOT });
    };
    try {
      const w = await line.join();
      expect([w.done, w.turn, w.lines]).toEqual([true, undefined, [`Running without waiting for other proofs: its own file in ${line.folder} cannot be used: EDQUOT: ${getSystemErrorMessage(-constants.errno.EDQUOT)}.`]]);
    } finally {
      broken.beforeOpen = undefined;
    }
    await line.join();
    const w = await line.join();
    const file = join(line.folder, (await w.file()) ?? "");
    await unlink(file);
    await writeFile(file, "someone else");
    await line.round();
    expect([w.done, w.turn, w.lines.at(-1)]).toEqual([true, undefined, `Running without waiting for other proofs: its own file in ${line.folder} cannot be used: another file has its name.`]);
    expect(await readFile(file, "utf8")).toBe("someone else");
  });
});

describe("the rules of the line, without files", () => {
  it("makes a missing lock at once in front, and 60 seconds later for each live file before it", () => {
    const none = { kind: "none" } as const;
    expect(judgeLock({}, none, 0, 5)).toEqual({ act: "make", counts: { free: 5 } });
    expect(judgeLock({ free: 5 }, none, 2, 4 + 2 * STALE_MS)).toEqual({ act: "wait", counts: { free: 5 } });
    expect(judgeLock({ free: 5 }, none, 2, 5 + 2 * STALE_MS).act).toBe("make");
  });

  it("removes a lock that stood still, passes one whose token stayed, and counts afresh for another token", () => {
    const lock = { kind: "lock", token: "a", mtimeMs: 1 } as const;
    const { counts } = judgeLock({ free: 1 }, lock, 0, 5);
    expect(counts).toEqual({ lock: { token: "a", mtimeMs: 1, since: 5 }, held: { token: "a", since: 5 } });
    expect(judgeLock(counts, lock, 0, 4 + STALE_MS).act).toBe("wait");
    expect(judgeLock(counts, lock, 0, 5 + STALE_MS).act).toBe("remove");
    const beaten = { ...lock, mtimeMs: 2 };
    expect(judgeLock(counts, beaten, 1, 4 + TURN_WAIT_MS + STALE_MS).act).toBe("wait");
    expect(judgeLock(counts, beaten, 1, 5 + TURN_WAIT_MS + STALE_MS).act).toBe("pass");
    expect(judgeLock(counts, { ...beaten, token: "b" }, 0, 5 + TURN_WAIT_MS)).toMatchObject({ act: "wait", counts: { held: { token: "b", since: 5 + TURN_WAIT_MS } } });
  });

  it("says a new number again within 5 minutes after the clock went back", () => {
    const said: string[] = [];
    const tell = teller((line) => void said.push(line));
    tell.waits(3, 100 * MINUTE);
    tell.clockMoved(10 * MINUTE);
    tell.waits(2, 15 * MINUTE - 1);
    expect(said).toEqual([waiting(3)]);
    tell.waits(2, 15 * MINUTE);
    expect(said).toEqual([waiting(3), waiting(2)]);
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
    for (const bad of [() => 0, () => Number.NaN, () => undefined, () => Infinity, boom]) expect(await waitForLoad({ ...s.queue, load: bad }, io(s))).toEqual({ ended: "unknown" });
    for (const bad of [() => 0, () => Number.NaN, boom]) expect(await waitForLoad({ ...s.queue, load: () => 99, cores: bad }, io(s))).toEqual({ ended: "unknown" });
    expect(clock.sleeps).toEqual([]);
    expect(s.lines).toEqual([]);
  });

  it("says whether its wait ended calm, gave up or lost the load", async () => {
    const wait = (...loads: (number | undefined)[]) => {
      const s = setup({ queue: { load: () => (loads.length > 1 ? loads.shift() : loads[0]) } });
      return waitForLoad(s.queue, io(s));
    };
    expect(await wait(12)).toEqual({ ended: "calm" });
    expect(await wait(30, 28, 12)).toEqual({ ended: "calm", high: { load: 28, cores: 10 } });
    expect(await wait(12.01)).toEqual({ ended: "busy", high: { load: 12.01, cores: 10 } });
    expect(await wait(28, undefined)).toEqual({ ended: "unknown", high: { load: 28, cores: 10 } });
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

describe("a run that times out on a busy machine", () => {
  const AGAIN = "Timed out while the machine was busy; running it once more when the load has fallen.";
  const couldNot = (where: string, load = "28.00") =>
    `Could not prove now: node check.mjs timed out ${where} while the machine was busy (load average ${load} on 10 cores). This says nothing about the change; run klyro prove again later.`;
  const HEAD_TIMED_OUT = "Head failed: `node check.mjs` timed out at the head after 10 min";
  type Load = number | undefined;
  interface Run {
    /** The load while the wait before this run reads it. */
    readonly wait: Load;
    /** The load once the run ended; that of the wait when left out. */
    readonly end?: Load;
    /** What the test command does; it hangs until its timeout by default. */
    readonly does?: "hang" | "check" | "head-fails" | "edit" | "litter" | "block";
  }

  /**
   * A proof whose runs go as listed. The timer of a run that hangs fires once the run has logged its
   * start, so what it does to the worktree is done by then. `poll` runs at each poll of a wait.
   */
  function busy(runs: readonly Run[], over: { deps?: Partial<ProveDeps>; env?: NodeJS.ProcessEnv; poll?: () => void } = {}) {
    let at = 0;
    let running = false;
    let reads = 0;
    let fire: (() => void) | undefined;
    const does = (i: number) => runs[i]?.does ?? "hang";
    const clock = new SteppedClock(() => over.poll?.());
    const s: Setup = setup({
      clock,
      ...(over.env !== undefined ? { env: over.env } : {}),
      queue: {
        load: () => {
          reads += 1;
          const now = runs[running ? at - 1 : at];
          if (!running) return now?.wait;
          // Read once right after a run that timed out; the wait for the next one comes after it.
          running = false;
          return now !== undefined && "end" in now ? now.end : now?.wait;
        },
      },
      deps: {
        spawn: ((program: string, args: string[], options: object) => {
          const what = does(at);
          at += 1;
          running = what !== "check" && what !== "head-fails";
          const child = spawn(program, args, { ...options, env: { ...(options as { env: NodeJS.ProcessEnv }).env, DO: what } });
          child.stdout?.once("data", () => fire?.());
          return child;
        }) as unknown as NonNullable<ProveDeps["spawn"]>,
        after: (ms, fn) => {
          if (ms !== KILL_GRACE_MS) fire = running ? fn : undefined;
          return () => undefined;
        },
        ...over.deps,
      },
    });
    return { s, clock, reads: () => reads };
  }

  const left = async (s: Setup) => {
    await writeFile(s.out, "an earlier proof\n");
  };

  it("runs the head once more when the load fell, and only that run counts", async () => {
    const { s, clock } = busy([{ wait: 28, end: 28 }, { wait: 8, does: "check" }, { wait: 8, does: "check" }]);
    const end = await run(s);
    expect(end.code).toBe(0);
    expect(clock.sleeps).toHaveLength(LOAD_WAIT_MS / POLL_MS);
    expect(s.lines).toContain(AGAIN);
    expect(s.lines.at(-1)).toMatch(/^Proved: /);
    expect(end.result?.runs).toMatchObject({ head: { code: 0, timedOut: false }, reverted: { code: 1, timedOut: false } });
    expect(JSON.parse(await readFile(s.out, "utf8"))).toEqual(end.result);
    // One turn for all three.
    expect(await s.runs()).toMatchObject([{ a: "new", lock: true }, { a: "new", lock: true }, { a: "old", lock: true }]);
    await expectClean(s);
  });

  it("runs the head once more after a calm start that ended busy, and after a first wait that could not read the load", async () => {
    for (const wait of [8, undefined]) {
      const { s } = busy([{ wait, end: 28 }, { wait: 8, does: "check" }, { wait: 8, does: "check" }]);
      expect((await run(s)).code, String(wait)).toBe(0);
      expect(s.lines[0], String(wait)).toBe(AGAIN);
      expect(await s.runs()).toHaveLength(3);
    }
  });

  it("runs the head once more after a wait that gave up, though the load is low at the end", async () => {
    const { s } = busy([{ wait: 28, end: 8 }, { wait: 8, does: "check" }, { wait: 8, does: "check" }]);
    expect((await run(s)).code).toBe(0);
    expect(s.lines).toContain(AGAIN);
    expect(await s.runs()).toHaveLength(3);
  });

  it("is a failed head when the second run fails, or times out after a calm wait, whatever the load at its end", async () => {
    const cases: [Run, string][] = [
      [{ wait: 8, does: "head-fails" }, "Head failed: `node check.mjs` fails at the head"],
      [{ wait: 8 }, HEAD_TIMED_OUT],
      [{ wait: 8, end: 28 }, HEAD_TIMED_OUT],
    ];
    for (const [second, line] of cases) {
      const { s } = busy([{ wait: 8, end: 28 }, second]);
      const end = await run(s);
      expect(end.code, line).toBe(1);
      expect(s.lines, line).toContain(line);
      expect(end.result, line).toMatchObject({ outcome: "head-failed", runs: { head: { timedOut: second.does === undefined } } });
      expect(JSON.parse(await readFile(s.out, "utf8")), line).toEqual(end.result);
      expect(await s.runs(), line).toHaveLength(2);
      await expectClean(s);
    }
  });

  it("could not prove when the second run times out after a wait that gave up or could not read the load", async () => {
    const seconds: Run[] = [{ wait: 28 }, { wait: 28, end: 8 }, { wait: undefined }];
    for (const second of seconds) {
      const { s } = busy([{ wait: 8, end: 28 }, second]);
      await left(s);
      expect(await run(s)).toEqual({ code: COULD_NOT_PROVE });
      expect(s.lines).toContain(couldNot("at the head"));
      expect(s.lines.at(-1)).toBe("  hanging");
      expect(await present(s.out)).toBe(false);
      expect(await s.runs()).toHaveLength(2);
      await expectClean(s);
    }
    expect(COULD_NOT_PROVE).toBe(75);
  });

  it("names the last load it read above the limit", async () => {
    const { s } = busy([{ wait: 40, end: 31.257 }, { wait: undefined }]);
    expect((await run(s)).code).toBe(COULD_NOT_PROVE);
    expect(s.lines).toContain(couldNot("at the head", "31.26"));
  });

  it("still says that it could not prove when what is at --out cannot be removed", async () => {
    const { s } = busy([{ wait: 8, end: 28 }, { wait: undefined }]);
    await mkdir(s.out);
    expect(await run(s)).toEqual({ code: COULD_NOT_PROVE });
    expect(s.lines).toContain(couldNot("at the head"));
    expect(s.lines).toContainEqual(expect.stringMatching(/^What is at --out .* could not be removed \(.*\); do not report it\.$/));
    expect(await present(s.out)).toBe(true);
    await expectClean(s);
  });

  it("ends the command with exit 75 and no result", async () => {
    const loads = [8, 28];
    const s = setup({ env: { DO: "hang" }, queue: { load: () => loads.shift() } });
    await left(s);
    const before = process.exitCode;
    let output = "";
    try {
      timer.after = (ms, fn) => {
        if (ms !== KILL_GRACE_MS) setImmediate(fn);
        return () => undefined;
      };
      const program = buildProgram({
        env: s.deps.env as Record<string, string>,
        paths: await tempPaths(),
        run: runProcess,
        out: (text) => (output += text),
        fail: () => expect.unreachable("exit 1 would say that the change failed"),
        interactive: async () => 0,
        clock: new FakeClock(),
        proveQueue: s.queue,
      });
      program.exitOverride();
      await program.parseAsync(["node", "klyro", "prove", "--dir", repo, "--base", "origin/main", "--out", s.out]);
      expect(process.exitCode).toBe(75);
    } finally {
      timer.after = undefined;
      process.exitCode = before;
    }
    expect(output).toContain(couldNot("at the head"));
    expect(await present(s.out)).toBe(false);
    await expectClean(s);
  });

  it("counts a timeout at once on a calm machine, without a load to read, and inside another proof", async () => {
    const cases: [Run, NodeJS.ProcessEnv][] = [
      [{ wait: 8 }, {}],
      [{ wait: undefined }, {}],
      [{ wait: 28 }, { [TURN_ENV]: TURN_HELD }],
    ];
    for (const [first, env] of cases) {
      const { s, reads } = busy([first], { env });
      expect((await run(s)).code).toBe(1);
      expect(s.lines).toContain(HEAD_TIMED_OUT);
      expect(s.lines).not.toContain(AGAIN);
      expect(await s.runs()).toHaveLength(1);
      if (TURN_ENV in env) expect(reads()).toBe(0);
      await expectClean(s);
    }
  });

  it("counts a head run that fails with an exit code at once, whatever the load", async () => {
    const { s } = busy([{ wait: 28, does: "head-fails" }]);
    expect((await run(s)).code).toBe(1);
    expect(s.lines).toContain("Head failed: `node check.mjs` fails at the head");
    expect(await s.runs()).toHaveLength(1);
    await expectClean(s);
  });

  it("does not run the head again over a tracked file that it changed, or a HEAD that moved", async () => {
    const { s } = busy([{ wait: 8, end: 28, does: "edit" }, { wait: 8 }]);
    await expect(run(s)).rejects.toThrow("the worktree changed (check.mjs) since the head run that timed out, so it was not run again");
    expect(await s.runs()).toHaveLength(1);
    expect(await present(s.out)).toBe(false);
    await git(repo, "checkout", "-q", "--", "check.mjs");
    await expectClean(s);

    let moved: Promise<unknown> | undefined;
    const other = busy([{ wait: 8, end: 28 }, { wait: 28 }], { poll: () => (moved ??= git(repo, "commit", "-q", "--allow-empty", "-m", "moved")) });
    await expect(run(other.s)).rejects.toThrow(/^HEAD moved from [0-9a-f]{7} to [0-9a-f]{7} since the head run/);
    expect(await other.s.runs()).toHaveLength(1);
    await expectClean(other.s);
  });

  it("runs the head again beside an untracked file that it left", async () => {
    const { s } = busy([{ wait: 8, end: 28, does: "litter" }, { wait: 8, does: "check" }, { wait: 8, does: "check" }]);
    expect((await run(s)).code).toBe(0);
    expect(await s.runs()).toHaveLength(3);
    await unlink(join(repo, "litter.txt"));
    await expectClean(s);
  });

  it("takes no timeout without the change as proof on a busy machine, and never runs it again", async () => {
    const seconds: Run[] = [{ wait: 8, end: 28 }, { wait: 28, end: 8 }];
    for (const second of seconds) {
      const { s } = busy([{ wait: 8, does: "check" }, second]);
      await left(s);
      expect(await run(s)).toEqual({ code: COULD_NOT_PROVE });
      expect(s.lines).toContain(couldNot("without the change"));
      expect(s.lines.at(-1)).toBe("  hanging");
      expect(await present(s.out)).toBe(false);
      expect((await s.runs()).map((r) => r.a)).toEqual(["new", "old"]);
      await expectClean(s);
    }
    const calm = busy([{ wait: 8, does: "check" }, { wait: 8 }]);
    expect((await run(calm.s)).code).toBe(0);
    expect(calm.s.lines.at(-1)).toMatch(/^Proved: .* \(timed out without the change\)$/);
  });

  it("keeps the journal and exits 1 when the files cannot be put back after a timeout without the change", async () => {
    const { s } = busy([{ wait: 8, does: "check" }, { wait: 8, end: 28, does: "block" }]);
    expect((await run(s)).code).toBe(1);
    expect(s.lines.at(-1)).toContain("The worktree could not be restored after the runs");
    expect(s.lines.join("\n")).not.toContain("Could not prove now");
    expect(await present(journal())).toBe(true);
    expect(await present(s.lock)).toBe(false);
  });

  it("ends on a signal during the wait before the second head run", async () => {
    const { signals, send } = signaller();
    const { s, clock } = busy([{ wait: 8, end: 28 }, { wait: 28 }], { deps: { signals }, poll: () => send("SIGTERM") });
    expect((await run(s)).code).toBe(143);
    expect(clock.sleeps).toHaveLength(1);
    expect(s.lines.at(-1)).toBe("Interrupted by SIGTERM while waiting; nothing was reverted.");
    expect(await s.runs()).toHaveLength(1);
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
