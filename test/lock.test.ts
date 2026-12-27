import { AsyncLocalStorage } from "node:async_hooks";
import { statSync } from "node:fs";
import type * as fsPromises from "node:fs/promises";
import { readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_LOCK_STALE_MS, LockTimeoutError, processAlive, withLock } from "../src/lock.js";
import { FakeClock, tempDir } from "./helpers.js";

/** One file call: a function of `node:fs/promises`, or `handle.<method>` on an open file. */
interface FileCall {
  readonly name: string;
  readonly path: string;
  /** The flags of an `open`. */
  readonly flags?: string | undefined;
}

const files = vi.hoisted(() => ({
  /** Runs before every file call; it may wait or throw. */
  before: undefined as ((call: FileCall) => Promise<void>) | undefined,
  /** Runs after every file call that worked. */
  after: undefined as ((call: FileCall) => void) | undefined,
  opened: 0,
  closed: 0,
}));

// A pass-through to the real files that can stop, pause or fail each call.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof fsPromises>();
  type AnyCall = (...args: unknown[]) => Promise<unknown>;
  const step = async (call: FileCall, run: () => Promise<unknown>): Promise<unknown> => {
    await files.before?.(call);
    const result = await run();
    files.after?.(call);
    return result;
  };
  const wrapHandle = (handle: fsPromises.FileHandle, path: string): fsPromises.FileHandle =>
    new Proxy(handle, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        const method = (value as AnyCall).bind(target);
        if (!["writeFile", "stat", "readFile", "close"].includes(String(key))) return method;
        return (...args: unknown[]) =>
          step({ name: `handle.${String(key)}`, path }, async () => {
            const result = await method(...args);
            if (key === "close") files.closed += 1;
            return result;
          });
      },
    });
  const wrapped: Record<string, unknown> = { ...real };
  for (const [name, value] of Object.entries(real)) {
    if (typeof value !== "function") continue;
    wrapped[name] = (...args: unknown[]) => {
      const path = String(args[0]);
      const flags = name === "open" ? String(args[1]) : undefined;
      return step({ name, path, flags }, async () => {
        const result = await (value as AnyCall)(...args);
        if (name !== "open") return result;
        files.opened += 1;
        return wrapHandle(result as fsPromises.FileHandle, path);
      });
    };
  }
  return wrapped;
});

beforeEach(() => {
  files.before = undefined;
  files.after = undefined;
  files.opened = 0;
  files.closed = 0;
});

afterEach(() => {
  // The clean-up of the temp folders goes through the mock too.
  files.before = undefined;
  expect(files.closed, "every opened handle is closed").toBe(files.opened);
});

describe("withLock", () => {
  it("holds the lock with this pid while running and frees it after, even on error", async () => {
    const file = join(await tempDir(), "x.lock");
    const clock = new FakeClock();
    await withLock(file, { clock }, async () => {
      expect((await readFile(file, "utf8")).trim()).toBe(String(process.pid));
    });
    await expect(withLock(file, { clock }, async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await withLock(file, { clock }, async () => {});
  });

  it("takes over a lock whose process has died", async () => {
    const file = join(await tempDir(), "x.lock");
    await writeFile(file, "999999\n");
    expect(await withLock(file, { clock: new FakeClock(), isAlive: () => false }, async () => "ran")).toBe("ran");
  });

  it("takes over an empty lock left by a holder that died before writing its pid, but waits for a new one", async () => {
    const file = join(await tempDir(), "x.lock");
    await writeFile(file, "");
    const clock = new FakeClock();
    await expect(withLock(file, { clock, waitMs: 1_000, retryMs: 500 }, async () => {})).rejects.toThrow(/\(starting\)/);
    const old = new Date(Date.now() - EMPTY_LOCK_STALE_MS - 1_000);
    await utimes(file, old, old);
    expect(await withLock(file, { clock }, async () => "ran")).toBe("ran");
  });

  it("waits for a live holder, then gives up", async () => {
    const file = join(await tempDir(), "x.lock");
    await writeFile(file, "4242\n");
    const clock = new FakeClock();
    await expect(withLock(file, { clock, waitMs: 2_000, retryMs: 500, isAlive: () => true }, async () => {})).rejects.toBeInstanceOf(
      LockTimeoutError,
    );
    expect(clock.sleeps).toEqual([500, 500, 500, 500]);
  });

  it("makes a second caller wait until the first has finished", async () => {
    const file = join(await tempDir(), "x.lock");
    const order: string[] = [];
    let entered: () => void = () => {};
    const firstIn = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = withLock(file, { clock: new FakeClock() }, async () => {
      order.push("first in");
      entered();
      await gate;
      order.push("first out");
    });
    // Start the second only once the first holds the lock. Its first wait
    // opens the gate, so the first finishes and frees the lock.
    await firstIn;
    const second = withLock(
      file,
      {
        clock: {
          now: () => 0,
          sleep: async () => {
            order.push("second waits");
            release();
            await new Promise((resolve) => setImmediate(resolve));
          },
        },
      },
      async () => {
        order.push("second in");
      },
    );
    await Promise.all([first, second]);
    expect(order.slice(0, 2)).toEqual(["first in", "second waits"]);
    expect(order.indexOf("second in")).toBeGreaterThan(order.indexOf("first out"));
  });
});

/** A pid no system gives. */
const DEAD_PID = 2 ** 30;
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface LoggedCall extends FileCall {
  readonly caller: string;
}

/**
 * Callers of one lock, told apart by name in every file call they make. Their
 * clock stands still, and a sleep of theirs waits for a `setImmediate`.
 */
class Callers {
  /** The file calls that worked, in order. */
  readonly log: LoggedCall[] = [];
  readonly inside = new Set<string>();
  readonly order: string[] = [];
  mostInside = 0;
  private readonly current = new AsyncLocalStorage<string>();
  private readonly sleeps = new Map<string, number>();
  private readonly finished = new Set<string>();
  private readonly stops: { caller: string; at: (call: FileCall) => boolean; until: () => boolean; reached: boolean }[] = [];

  constructor(readonly file: string) {
    files.before = async (call) => {
      const caller = this.current.getStore();
      if (caller === undefined) return;
      const stop = this.stops.find((s) => !s.reached && s.caller === caller && s.at(call));
      if (stop === undefined) return;
      stop.reached = true;
      while (!stop.until()) await tick();
    };
    files.after = (call) => {
      const caller = this.current.getStore();
      if (caller !== undefined) this.log.push({ ...call, caller });
    };
  }

  slept(caller: string): number {
    return this.sleeps.get(caller) ?? 0;
  }

  /** Stops `caller` right before the first call `at` picks, until `until`; the result waits until it got there. */
  stop(caller: string, at: (call: FileCall) => boolean, until: () => boolean): () => Promise<void> {
    const stop = { caller, at, until, reached: false };
    this.stops.push(stop);
    return async () => {
      while (!stop.reached && !this.finished.has(caller)) await tick();
      expect(stop.reached, `${caller} got to its stop`).toBe(true);
    };
  }

  /** Runs `caller` through the lock; inside it, it stays until `stay` says it may go. */
  run(
    caller: string,
    stay: () => boolean,
    options: { waitMs?: number; isAlive?: (pid: number) => boolean; whileInside?: () => Promise<void> } = {},
  ): Promise<void> {
    const { whileInside, ...lockOptions } = options;
    const clock = {
      now: () => 0,
      sleep: async () => {
        this.sleeps.set(caller, this.slept(caller) + 1);
        await tick();
      },
    };
    return this.current.run(caller, async () => {
      try {
        await withLock(this.file, { clock, ...lockOptions }, async () => {
          this.inside.add(caller);
          this.order.push(caller);
          this.mostInside = Math.max(this.mostInside, this.inside.size);
          while (!stay()) await tick();
          await whileInside?.();
          this.inside.delete(caller);
        });
      } finally {
        this.finished.add(caller);
      }
    });
  }

  /** Whether `other` slept once, is inside too, or has finished: when a caller inside may go. */
  met(other: string): () => boolean {
    return () => this.slept(other) > 0 || this.inside.has(other) || this.finished.has(other);
  }

  /** The paths `caller` removed so far. */
  removed(caller: string): string[] {
    return this.log.filter((c) => c.caller === caller && c.name === "rm").map((c) => c.path);
  }

  /** The files `caller` made so far. */
  made(caller: string): string[] {
    return this.log.filter((c) => c.caller === caller && c.name === "open" && c.flags === "wx").map((c) => c.path);
  }
}

/** How many guards deep a path is: 0 for the lock, 1 for its guard, 2 for the guard's guard. */
const depth = (path: string): number => path.match(/\.[0-9a-f]{16}\.lock/g)?.length ?? 0;
const makes = (level: number) => (call: FileCall) => call.name === "open" && call.flags === "wx" && depth(call.path) === level;
const removes = (level: number) => (call: FileCall) => call.name === "rm" && depth(call.path) === level;
const writesPid = (level: number) => (call: FileCall) => call.name === "handle.writeFile" && depth(call.path) === level;

async function deadLock(): Promise<string> {
  const file = join(await tempDir(), "x.lock");
  await writeFile(file, `${DEAD_PID}\n`);
  return file;
}

/** The guard a caller would make to remove the dead lock at `file`, found by failing the call that makes it. */
async function guardOf(file: string): Promise<string> {
  let guard = "";
  files.before = async (call) => {
    if (!makes(1)(call)) return;
    guard = call.path;
    throw new Error("only the name was needed");
  };
  await expect(withLock(file, { clock: new FakeClock() }, async () => {})).rejects.toThrow("only the name was needed");
  files.before = undefined;
  expect(guard).toMatch(/\/x\.lock\.[0-9a-f]{16}\.lock$/);
  return guard;
}

async function makeOld(file: string): Promise<void> {
  const old = new Date(Date.now() - EMPTY_LOCK_STALE_MS - 1_000);
  await utimes(file, old, old);
}

describe("withLock, when a dead holder's lock is taken over", () => {
  it("lets one of two waiters run at a time when one stops right before it removes the dead lock", async () => {
    const file = await deadLock();
    const callers = new Callers(file);
    const stopped = callers.stop("a", removes(0), () => callers.inside.has("b") || callers.slept("b") >= 3);
    const a = callers.run("a", callers.met("b"));
    await stopped();
    const b = callers.run("b", callers.met("a"));
    await Promise.all([a, b]);
    expect(callers.mostInside).toBe(1);
    expect([...callers.order].sort()).toEqual(["a", "b"]);
    expect(await readdir(dirname(file))).toEqual([]);
  });

  it("lets one of two waiters run at a time when one stops right before it reads the lock again under its guard", async () => {
    const file = await deadLock();
    const callers = new Callers(file);
    const readsAgain = (call: FileCall): boolean => call.name === "open" && call.flags === "r" && call.path === file && callers.made("a").length === 1;
    const stopped = callers.stop("a", readsAgain, () => callers.inside.has("b") || callers.slept("b") >= 3);
    const a = callers.run("a", callers.met("b"));
    await stopped();
    const b = callers.run("b", callers.met("a"));
    await Promise.all([a, b]);
    expect(callers.mostInside).toBe(1);
    expect([...callers.order].sort()).toEqual(["a", "b"]);
    expect(await readdir(dirname(file))).toEqual([]);
  });

  it("leaves the new lock alone when the dead one was taken over before the guard was made", async () => {
    const file = await deadLock();
    const callers = new Callers(file);
    const stopped = callers.stop("a", makes(1), () => callers.inside.has("b"));
    const a = callers.run("a", () => true);
    await stopped();
    let removedByA: string[] = [];
    let left: string[] = [];
    const b = callers.run("b", callers.met("a"), {
      whileInside: async () => {
        removedByA = callers.removed("a");
        left = await readdir(dirname(file));
      },
    });
    await Promise.all([a, b]);
    expect(callers.made("a").map(depth)).toEqual([1, 0]);
    expect(removedByA).toEqual([callers.made("a")[0]]);
    expect(left).toEqual(["x.lock"]);
    expect(callers.slept("a")).toBeGreaterThan(0);
    expect(callers.order).toEqual(["b", "a"]);
    expect(callers.mostInside).toBe(1);
  });

  it("leaves a new guard alone when the dead guard was removed before the guard's own guard was made", async () => {
    const file = await deadLock();
    const guard = await guardOf(file);
    await writeFile(guard, `${DEAD_PID}\n`);
    const callers = new Callers(file);
    let bAtStop = false;
    let looked = false;
    const aStopped = callers.stop("a", makes(2), () => bAtStop);
    const bStopped = callers.stop("b", removes(0), () => looked);
    const a = callers.run("a", callers.met("b"));
    await aStopped();
    const b = callers.run("b", callers.met("a"));
    await bStopped();
    bAtStop = true;
    while (callers.slept("a") === 0) await tick();
    const removedByA = callers.removed("a");
    const guardText = await readFile(guard, "utf8");
    looked = true;
    await Promise.all([a, b]);
    expect(removedByA.map(depth)).toEqual([2]);
    expect(guardText).toBe(`${process.pid}\n`);
    expect(callers.mostInside).toBe(1);
    expect([...callers.order].sort()).toEqual(["a", "b"]);
    expect(await readdir(dirname(file))).toEqual([]);
  });

  it("makes no guard while another caller stops right before it removes the dead guard", async () => {
    const file = await deadLock();
    const guard = await guardOf(file);
    await writeFile(guard, `${DEAD_PID}\n`);
    const callers = new Callers(file);
    let madeByB: string[] | undefined;
    const stopped = callers.stop("a", removes(1), () => {
      if (callers.slept("b") < 3) return false;
      madeByB = callers.made("b");
      return true;
    });
    const a = callers.run("a", callers.met("b"));
    await stopped();
    const b = callers.run("b", callers.met("a"));
    await Promise.all([a, b]);
    expect(madeByB).toEqual([]);
    expect(callers.mostInside).toBe(1);
    expect([...callers.order].sort()).toEqual(["a", "b"]);
    expect(await readdir(dirname(file))).toEqual([]);
  });

  it.each([{ start: "a dead lock", withGuard: false }, { start: "a dead lock with a dead guard", withGuard: true }])(
    "lets 20 callers run one at a time from $start, whatever the timing",
    async ({ withGuard }) => {
      for (let seed = 1; seed <= 50; seed += 1) {
        files.before = undefined;
        const file = await deadLock();
        if (withGuard) await writeFile(await guardOf(file), `${DEAD_PID}\n`);
        // mulberry32: the same pauses for the same seed.
        let state = seed;
        const random = (): number => {
          state = (state + 0x6d2b79f5) | 0;
          let t = Math.imul(state ^ (state >>> 15), 1 | state);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
        };
        let calls = 0;
        let waiting = 0;
        let ran = 0;
        // Until the others made up to `most` more file calls, or until every caller left waits here.
        const letOthersGo = async (most: number): Promise<void> => {
          const until = calls + Math.floor(random() * most);
          waiting += 1;
          while (calls < until && waiting < 20 - ran) await tick();
          waiting -= 1;
        };
        // Mostly short, and now and then long enough for another caller's whole takeover.
        const pause = async (): Promise<void> => {
          if (random() < 0.1) return letOthersGo(400);
          for (let n = Math.floor(random() * 4); n > 0; n -= 1) await tick();
        };
        files.before = async () => {
          calls += 1;
          await pause();
        };
        let inside = 0;
        let most = 0;
        const clock = { now: () => 0, sleep: () => tick().then(() => letOthersGo(40)) };
        const results = await Promise.allSettled(
          Array.from({ length: 20 }, () =>
            withLock(file, { clock }, async () => {
              inside += 1;
              most = Math.max(most, inside);
              await letOthersGo(random() < 0.2 ? 400 : 10);
              inside -= 1;
              ran += 1;
            }),
          ),
        );
        files.before = undefined;
        const errors = results.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : []));
        expect({ seed, errors, most, ran, left: await readdir(dirname(file)) }).toEqual({ seed, errors: [], most: 1, ran: 20, left: [] });
      }
    },
    120_000,
  );

  it.each([
    { guardIs: "a guard whose process is dead", text: `${DEAD_PID}\n`, old: false },
    { guardIs: "an old empty guard", text: "", old: true },
  ])("is not blocked by $guardIs", async ({ text, old }) => {
    const file = await deadLock();
    const guard = await guardOf(file);
    await writeFile(guard, text);
    if (old) await makeOld(guard);
    const clock = new FakeClock();
    await withLock(file, { clock }, async () => {
      expect(await readdir(dirname(file))).toEqual(["x.lock"]);
      expect(await readFile(file, "utf8")).toBe(`${process.pid}\n`);
    });
    expect(clock.sleeps).toEqual([]);
    expect(await readdir(dirname(file))).toEqual([]);
  });

  it.each([
    { guardIs: "a guard whose process is alive", text: `${process.pid}\n`, holder: `pid ${process.pid}` },
    { guardIs: "a new empty guard", text: "", holder: "starting" },
  ])("waits for $guardIs, then gives up", async ({ text, holder }) => {
    const file = await deadLock();
    const guard = await guardOf(file);
    await writeFile(guard, text);
    const clock = new FakeClock();
    const error = await withLock(file, { clock, waitMs: 1_000, retryMs: 500 }, async () => {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LockTimeoutError);
    expect((error as Error).message).toBe(`another klyro (${holder}) still holds ${file}; try again when it finishes`);
    expect(clock.sleeps).toEqual([500, 500]);
    expect(await readFile(file, "utf8")).toBe(`${DEAD_PID}\n`);
    expect(await readFile(guard, "utf8")).toBe(text);
  });

  it("does not ask the caller's isAlive about a guard, which may judge the lock file itself", async () => {
    const file = join(await tempDir(), "x.lock");
    await writeFile(file, `${process.pid}\n`);
    await makeOld(file);
    const oldLock = statSync(file).mtimeMs;
    // As `klyro egress serve` after a restart: no pid counts while the old lock file is there.
    const isAlive = (pid: number): boolean => statSync(file, { throwIfNoEntry: false })?.mtimeMs !== oldLock && processAlive(pid);
    const callers = new Callers(file);
    let gaveUp = false;
    const stopped = callers.stop("a", removes(0), () => gaveUp && callers.slept("b") >= 3);
    const a = callers.run("a", callers.met("b"), { isAlive });
    await stopped();
    await expect(callers.run("impatient", () => true, { isAlive, waitMs: 0 })).rejects.toBeInstanceOf(LockTimeoutError);
    gaveUp = true;
    const b = callers.run("b", callers.met("a"), { isAlive });
    await Promise.all([a, b]);
    expect(callers.removed("impatient")).toEqual([]);
    expect(callers.removed("b")).toEqual([file]);
    expect(callers.mostInside).toBe(1);
    expect([...callers.order].sort()).toEqual(["a", "b"]);
  });

  it("reports a failed removal, leaves no guard, and lets the next caller in", async () => {
    const file = await deadLock();
    files.before = async (call) => {
      if (!removes(0)(call)) return;
      files.before = undefined;
      throw new Error("the disk said no");
    };
    await expect(withLock(file, { clock: new FakeClock() }, async () => {})).rejects.toThrow("the disk said no");
    expect(await readdir(dirname(file))).toEqual(["x.lock"]);
    expect(await withLock(file, { clock: new FakeClock() }, async () => "ran")).toBe("ran");
  });
});

describe("withLock, when its own file is replaced", () => {
  it("does not remove a file that replaced its own while it ran", async () => {
    const file = join(await tempDir(), "x.lock");
    await withLock(file, { clock: new FakeClock() }, async () => {
      await rm(file);
      await writeFile(file, "4242\n");
    });
    expect(await readFile(file, "utf8")).toBe("4242\n");
  });

  it("does not mind when its own file is gone at the end", async () => {
    const file = join(await tempDir(), "x.lock");
    expect(
      await withLock(file, { clock: new FakeClock() }, async () => {
        await rm(file);
        return "ran";
      }),
    ).toBe("ran");
  });

  it("runs only once it has the lock when its empty file was taken over before it wrote its pid", async () => {
    const file = join(await tempDir(), "x.lock");
    const callers = new Callers(file);
    const stopped = callers.stop("a", writesPid(0), () => callers.inside.has("b"));
    const a = callers.run("a", () => true);
    await stopped();
    await makeOld(file);
    let sleptInside = 0;
    const b = callers.run("b", callers.met("a"), {
      whileInside: async () => {
        sleptInside = callers.slept("a");
      },
    });
    await Promise.all([a, b]);
    expect(sleptInside).toBeGreaterThan(0);
    expect(callers.order).toEqual(["b", "a"]);
    expect(callers.mostInside).toBe(1);
    expect(await readdir(dirname(file))).toEqual([]);
  });

  it("removes neither the lock nor the other guard when its empty guard was taken over", async () => {
    const file = await deadLock();
    const guard = await guardOf(file);
    const callers = new Callers(file);
    let bAtStop = false;
    let looked = false;
    const aStopped = callers.stop("a", writesPid(1), () => bAtStop);
    const bStopped = callers.stop("b", removes(0), () => looked);
    const a = callers.run("a", callers.met("b"));
    await aStopped();
    await makeOld(guard);
    const b = callers.run("b", callers.met("a"));
    await bStopped();
    const newGuard = (await stat(guard, { bigint: true })).ino;
    bAtStop = true;
    while (callers.slept("a") === 0) await tick();
    const removedByA = callers.removed("a");
    const lockText = await readFile(file, "utf8");
    const guardAfter = (await stat(guard, { bigint: true })).ino;
    looked = true;
    await Promise.all([a, b]);
    expect(removedByA).toEqual([]);
    expect(lockText).toBe(`${DEAD_PID}\n`);
    expect(guardAfter).toBe(newGuard);
    expect(callers.mostInside).toBe(1);
    expect([...callers.order].sort()).toEqual(["a", "b"]);
    expect(await readdir(dirname(file))).toEqual([]);
  });

  it("leaves no file when it cannot write its pid", async () => {
    const file = join(await tempDir(), "x.lock");
    files.before = async (call) => {
      if (writesPid(0)(call)) throw new Error("no space left");
    };
    await expect(withLock(file, { clock: new FakeClock() }, async () => {})).rejects.toThrow("no space left");
    expect(await readdir(dirname(file))).toEqual([]);
  });
});

describe("withLock's file handles", () => {
  const balanced = (): void => {
    expect(files.opened).toBeGreaterThan(0);
    expect(files.closed).toBe(files.opened);
  };

  it("closes its own handle after a run, only once the lock is removed", async () => {
    const file = join(await tempDir(), "x.lock");
    const callers = new Callers(file);
    await callers.run("a", () => files.opened === 1 && files.closed === 0);
    expect(callers.log.slice(-2).map((c) => [c.name, c.path])).toEqual([
      ["rm", file],
      ["handle.close", file],
    ]);
    balanced();
  });

  it("closes every handle after a failed run", async () => {
    const file = await deadLock();
    await expect(withLock(file, { clock: new FakeClock() }, async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    balanced();
  });

  it("closes every handle after a timeout", async () => {
    const file = join(await tempDir(), "x.lock");
    await writeFile(file, `${process.pid}\n`);
    await expect(withLock(file, { clock: new FakeClock(), waitMs: 1_000 }, async () => {})).rejects.toBeInstanceOf(LockTimeoutError);
    balanced();
  });

  it("closes every handle after a failed takeover", async () => {
    const file = await deadLock();
    files.before = async (call) => {
      if (removes(0)(call)) throw new Error("the disk said no");
    };
    await expect(withLock(file, { clock: new FakeClock() }, async () => {})).rejects.toThrow("the disk said no");
    balanced();
  });
});
