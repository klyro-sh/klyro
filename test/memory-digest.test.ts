import type * as fsp from "node:fs/promises";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../src/cli.js";
import type * as fsutil from "../src/fsutil.js";
import { type Fact, MemoryStore, memoryFile } from "../src/memory.js";
import { DIGEST_COST, digestDate, digestFile, digestStateFile, latestDigest, parseDigest } from "../src/memory-digest.js";
import { type Runner, runProcess } from "../src/exec.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";
import type { MemoryDigestRepo } from "../src/memory-digest-types.js";

/** Faults armed by single tests: each runs before the real call and may throw. */
const fault = vi.hoisted(() => ({
  write: undefined as ((file: string) => Promise<void>) | undefined,
  readdir: undefined as ((dir: string) => void) | undefined,
  readFile: undefined as ((file: string) => void) | undefined,
  rm: undefined as ((path: string) => void) | undefined,
}));

vi.mock("../src/fsutil.js", async (importOriginal) => {
  const real = await importOriginal<typeof fsutil>();
  return {
    ...real,
    writeFileAtomic: async (...args: Parameters<typeof real.writeFileAtomic>) => {
      await fault.write?.(args[0]);
      return real.writeFileAtomic(...args);
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof fsp>();
  const readdirFaulty = (async (...args: Parameters<typeof real.readdir>) => {
    fault.readdir?.(String(args[0]));
    return (real.readdir as (...a: unknown[]) => Promise<unknown>)(...args);
  }) as typeof real.readdir;
  const readFileFaulty = (async (...args: Parameters<typeof real.readFile>) => {
    fault.readFile?.(String(args[0]));
    return (real.readFile as (...a: unknown[]) => Promise<unknown>)(...args);
  }) as typeof real.readFile;
  const rmFaulty = (async (...args: Parameters<typeof real.rm>) => {
    fault.rm?.(String(args[0]));
    return real.rm(...args);
  }) as typeof real.rm;
  const faulty = { readdir: readdirFaulty, readFile: readFileFaulty, rm: rmFaulty };
  return { ...real, default: { ...real, ...faulty }, ...faulty };
});

afterEach(() => {
  fault.write = undefined;
  fault.readdir = undefined;
  fault.readFile = undefined;
  fault.rm = undefined;
  vi.restoreAllMocks();
});

const NOW = Date.parse("2026-12-10T12:00:00Z");
const HOUR = 60 * 60_000;

/** A fact as stored; `n` picks a unique id. */
function fact(n: number, text: string, at: string, extra: Partial<Fact> = {}): Fact {
  return { id: `M-${n.toString(16).padStart(6, "0")}`, text, seen: [{ at, by: "w1" }], ...extra };
}

async function setup(config: Record<string, unknown> = {}) {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await mkdir(paths.stateDir, { recursive: true });
  const clock = new FakeClock(NOW);
  const runner = fakeRunner(() => undefined);
  const io = { fails: 0 };
  const configure = async (extra: Record<string, unknown>) =>
    writeFile(paths.configFile, JSON.stringify({ timeZone: "UTC", ...config, ...extra }));
  await configure({});
  const klyro = async (...args: string[]) => {
    let out = "";
    const program = buildProgram({
      env: { KLYRO_SESSION: "w1" },
      paths,
      clock,
      // tar is real, so klyro daily's snapshot step succeeds.
      run: (async (p, a, o) => (p === "tar" ? runProcess(p, a, o) : runner.run(p, a, o))) satisfies Runner,
      out: (text) => {
        out += text;
      },
      fail: () => {
        io.fails += 1;
      },
      interactive: async () => 0,
    });
    program.exitOverride();
    for (const command of program.commands) command.exitOverride();
    await program.parseAsync(["node", "klyro", ...args]);
    return out;
  };
  const writeMemory = async (repo: string, facts: readonly Fact[]) => {
    const file = memoryFile(paths.stateDir, repo);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, `${JSON.stringify({ version: 1, repo, facts }, null, 2)}\n`);
  };
  const broken = async (repo: string) => {
    const file = memoryFile(paths.stateDir, repo);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "{ not json");
    return file;
  };
  const stateFile = digestStateFile(paths.stateDir);
  const state = async () => JSON.parse(await readFile(stateFile, "utf8")) as { checkedOn: string | null; repos: Record<string, { sentAt: string; recalls: number }> };
  const setState = (repos: Record<string, { sentAt: string; recalls: number }>, checkedOn: string | null = null) =>
    writeFile(stateFile, JSON.stringify({ version: 1, checkedOn, repos }));
  const report = (date = "2026-12-10") => readFile(digestFile(paths.stateDir, date), "utf8");
  const reports = async () => readdir(join(paths.stateDir, "reports")).catch(() => [] as string[]);
  const store = new MemoryStore({ stateDir: paths.stateDir, clock });
  return { paths, clock, runner, io, configure, klyro, writeMemory, broken, stateFile, state, setState, report, reports, store };
}

const added = (n: number, start = 1, at = "2026-12-10T10:00:00.000Z") => Array.from({ length: n }, (_, i) => fact(start + i, `fact ${start + i}`, at));

describe("memoryDigest config", () => {
  it("is set through klyro config set and validated", async () => {
    const k = await setup();
    await k.klyro("config", "set", "memoryDigest.at", "18:30");
    await k.klyro("config", "set", "memoryDigest.minActivity", "5");
    const raw = JSON.parse(await readFile(k.paths.configFile, "utf8"));
    expect(raw.memoryDigest).toEqual({ at: "18:30", minActivity: 5 });
    await expect(k.klyro("config", "set", "memoryDigest.at", "25:00")).rejects.toThrow("must be a 24-hour time such as 23:00");
    await expect(k.klyro("config", "set", "memoryDigest.minActivity", "0")).rejects.toThrow();
  });
});

describe("klyro memory-digest", () => {
  it("lists only repos at the threshold and moves only their sentAt", async () => {
    const k = await setup();
    const old = { sentAt: "2026-12-09T00:00:00.000Z", recalls: 0 };
    await k.setState({ "o/a": old, "o/b": old });
    await k.writeMemory("o/a", added(3));
    await k.writeMemory("o/b", added(1, 10));
    const out = await k.klyro("memory-digest");
    const file = digestFile(k.paths.stateDir, "2026-12-10");
    expect(out).toContain(`memory digest: wrote ${file} for 1 repo\n`);
    const text = await k.report();
    expect(text).toContain("## o/a\n");
    expect(text).not.toContain("## o/b");
    expect((await k.state()).repos).toEqual({ "o/a": { sentAt: new Date(NOW).toISOString(), recalls: 0 }, "o/b": old });
    // The digest starts no program: no tmux, no claude, no gh.
    expect(k.runner.calls).toEqual([]);
    expect(k.io.fails).toBe(0);

    // o/b's activity adds up across runs until it reaches the threshold.
    k.clock.advance(HOUR);
    await k.writeMemory("o/b", [...added(1, 10), ...added(2, 11, "2026-12-10T12:30:00.000Z")]);
    await k.klyro("memory-digest");
    expect(await k.report()).toContain("## o/b\n\nSince 2026-12-09 00:00 UTC: 3 added, 0 retired, 0 recalls.");
  });

  it("counts recalls toward activity, and only new ones", async () => {
    const k = await setup();
    await k.setState({ "o/a": { sentAt: "2026-12-10T11:00:00.000Z", recalls: 2 } });
    await k.writeMemory("o/a", [fact(1, "one", "2026-12-01T00:00:00.000Z", { recalled: { count: 5, at: "2026-12-10T11:30:00.000Z" } })]);
    await k.klyro("memory-digest");
    expect(await k.report()).toContain("Since 2026-12-10 11:00 UTC: 0 added, 0 retired, 3 recalls.");
    expect((await k.state()).repos["o/a"]?.recalls).toBe(5);
    const second = await k.klyro("memory-digest");
    expect(second).toBe("memory digest: no repo reached 3 (most activity: 0 in o/a)\n");
  });

  it("shows one recall in the singular", async () => {
    const k = await setup({ memoryDigest: { minActivity: 1 } });
    await k.setState({ "o/a": { sentAt: "2026-12-10T11:00:00.000Z", recalls: 0 } });
    await k.writeMemory("o/a", [fact(1, "one", "2026-12-01T00:00:00.000Z", { recalled: { count: 1, at: "2026-12-10T11:30:00.000Z" } })]);
    await k.klyro("memory-digest");
    const text = await k.report();
    expect(text).toContain("0 added, 0 retired, 1 recall.");
    expect(text).toContain('recalled  M-000001  1 time  "one"');
  });

  it("lists at most 5 live recalled facts by count, then newer recall, then id", async () => {
    const k = await setup({ memoryDigest: { minActivity: 1 } });
    const r = (count: number, at: string) => ({ recalled: { count, at } });
    await k.writeMemory("o/a", [
      fact(1, "a", "2026-12-01T00:00:00.000Z", r(2, "2026-12-05T00:00:00.000Z")),
      fact(2, "b", "2026-12-01T00:00:00.000Z", r(2, "2026-12-06T00:00:00.000Z")),
      fact(3, "c", "2026-12-01T00:00:00.000Z", r(9, "2026-12-01T00:00:00.000Z")),
      fact(4, "d", "2026-12-01T00:00:00.000Z", r(2, "2026-12-06T00:00:00.000Z")),
      fact(5, "e", "2026-12-01T00:00:00.000Z", r(1, "2026-12-09T00:00:00.000Z")),
      fact(6, "f", "2026-12-01T00:00:00.000Z", r(1, "2026-12-08T00:00:00.000Z")),
      fact(7, "g", "2026-12-01T00:00:00.000Z", { ...r(50, "2026-12-09T00:00:00.000Z"), retired: { at: "2026-12-02T00:00:00.000Z", by: "w", reason: "old" } }),
    ]);
    await k.klyro("memory-digest");
    const lines = (await k.report()).split("\n").filter((l) => l.startsWith("recalled"));
    expect(lines).toEqual([
      'recalled  M-000003  9 times  "c"',
      'recalled  M-000002  2 times  "b"',
      'recalled  M-000004  2 times  "d"',
      'recalled  M-000001  2 times  "a"',
      'recalled  M-000005  1 time  "e"',
    ]);
  });

  it("prints 20 added lines and says how many more there are", async () => {
    const k = await setup();
    await k.writeMemory("o/a", added(23));
    await k.klyro("memory-digest");
    const text = await k.report();
    expect(text.split("\n").filter((l) => l.startsWith("added"))).toHaveLength(20);
    expect(text).toContain("\nAnd 3 more added; klyro recall o/a --all lists them.");
  });

  it("lists a fact added and retired in one window in both", async () => {
    const k = await setup({ memoryDigest: { minActivity: 2 } });
    await k.writeMemory("o/a", [fact(1, "x", "2026-12-10T10:00:00.000Z", { retired: { at: "2026-12-10T11:00:00.000Z", by: "w2", reason: "wrong" } })]);
    await k.klyro("memory-digest");
    const text = await k.report();
    expect(text).toContain("Since the first fact: 1 added, 1 retired, 0 recalls.");
    expect(text).toContain('added     M-000001  2026-12-10  "w1"  "x"');
    expect(text).toContain('retired   M-000001  2026-12-10  "w2"  reason "wrong"  "x"');
  });

  it("merges a second run of the day into the file, adding or replacing sections", async () => {
    const k = await setup();
    await k.writeMemory("o/a", added(3));
    await k.klyro("memory-digest");
    const first = await k.report();
    const sectionA = first.slice(first.indexOf("## o/a"));

    k.clock.advance(HOUR);
    await k.writeMemory("o/b", added(3, 10));
    const out = await k.klyro("memory-digest");
    const merged = await k.report();
    expect(merged.startsWith(`# Klyro memory digest, 2026-12-10\n\n${DIGEST_COST}\n\n## o/a\n`)).toBe(true);
    expect(merged.indexOf("## o/a")).toBeLessThan(merged.indexOf("## o/b"));
    expect(merged).toContain(sectionA.trimEnd());
    // Printed: the merged file as written, then the line.
    expect(out).toBe(`${merged}memory digest: wrote ${digestFile(k.paths.stateDir, "2026-12-10")} for 1 repo\n`);

    k.clock.advance(HOUR);
    await k.writeMemory("o/a", [...added(3), ...added(3, 20, "2026-12-10T13:30:00.000Z")]);
    await k.klyro("memory-digest");
    const replaced = await k.report();
    expect(replaced.match(/^## o\/a$/gm)).toHaveLength(1);
    expect(replaced).toContain("Since 2026-12-10 12:00 UTC: 3 added");
    expect(replaced).toContain("## o/b");
  });

  it("replaces a day's file whose first line is not the digest's title", async () => {
    const k = await setup();
    await mkdir(join(k.paths.stateDir, "reports"), { recursive: true });
    await writeFile(digestFile(k.paths.stateDir, "2026-12-10"), "something else\n## o/z\n");
    await k.writeMemory("o/a", added(3));
    await k.klyro("memory-digest");
    expect(await k.report()).not.toContain("o/z");
  });

  it("starts the next window at the clock before the run, so a fact written during it is listed next", async () => {
    const k = await setup();
    await k.writeMemory("o/a", added(3));
    fault.write = async (file) => {
      if (!file.includes("/reports/memory-")) return;
      fault.write = undefined;
      k.clock.advance(1);
      await k.store.remember("o/a", "written during the run", "w9");
    };
    await k.klyro("memory-digest");
    expect((await k.state()).repos["o/a"]?.sentAt).toBe(new Date(NOW).toISOString());
    k.clock.advance(HOUR);
    await k.configure({ memoryDigest: { minActivity: 1 } });
    await k.klyro("memory-digest");
    expect(await k.report()).toContain('"written during the run"');
  });

  it("lets a second run start only after the first wrote its state, so neither loses sections or sentAt", async () => {
    const k = await setup();
    await k.writeMemory("o/a", added(3));
    // The second run waits on the lock through the clock; it may retry only once the first has finished.
    let release = () => {};
    const firstDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The second run either waits on the lock or, without one, reads the day's report: the first run's write goes on only after.
    let secondReady = () => {};
    const ready = new Promise<void>((resolve) => {
      secondReady = resolve;
    });
    k.clock.sleep = async (ms) => {
      secondReady();
      await firstDone;
      k.clock.advance(ms);
    };
    let second: Promise<string> | undefined;
    fault.write = async (file) => {
      if (!file.includes("/reports/memory-")) return;
      fault.write = undefined;
      // Mid-write of the first run: o/b reaches the threshold and a second run starts.
      await k.writeMemory("o/b", added(3, 10));
      k.clock.advance(1);
      fault.readFile = (path) => {
        if (path.includes("/reports/memory-")) secondReady();
      };
      second = k.klyro("memory-digest");
      await ready;
    };
    const first = await k.klyro("memory-digest");
    release();
    const out = await second;
    expect(first).toMatch(/wrote .* for 1 repo\n$/);
    expect(out).toMatch(/wrote .* for 1 repo\n$/);
    expect(k.clock.time).toBeGreaterThan(NOW + 1);
    const text = await k.report();
    expect(text.match(/^## o\/a$/gm)).toHaveLength(1);
    expect(text.match(/^## o\/b$/gm)).toHaveLength(1);
    expect((await k.state()).repos).toEqual({
      "o/a": { sentAt: new Date(NOW).toISOString(), recalls: 0 },
      // Taken under the lock, after the wait: never behind the first run's.
      "o/b": { sentAt: new Date(k.clock.time).toISOString(), recalls: 0 },
    });
  });

  it("counts a fact added or retired at exactly the window start, so none is lost", async () => {
    const k = await setup({ memoryDigest: { minActivity: 2 } });
    const sentAt = "2026-12-10T11:00:00.000Z";
    await k.setState({ "o/a": { sentAt, recalls: 0 } });
    await k.writeMemory("o/a", [
      fact(1, "same ms", sentAt),
      fact(2, "retired same ms", "2026-12-01T00:00:00.000Z", { retired: { at: sentAt, by: "w", reason: "x" } }),
      fact(3, "before", "2026-12-10T10:59:59.999Z"),
    ]);
    await k.klyro("memory-digest");
    const text = await k.report();
    expect(text).toContain("Since 2026-12-10 11:00 UTC: 1 added, 1 retired, 0 recalls.");
    expect(text).toContain('added     M-000001  2026-12-10  "w1"  "same ms"');
    expect(text).toContain('retired   M-000002  2026-12-10  "w"  reason "x"  "retired same ms"');
    expect(text).not.toContain('"before"');
  });

  it("stores the recall sum read before the report, and counts a recall made during the write next", async () => {
    const k = await setup();
    await k.writeMemory("o/a", [fact(1, "zuke runs tests", "2026-12-01T00:00:00.000Z", { recalled: { count: 3, at: "2026-12-09T00:00:00.000Z" } })]);
    fault.write = async (file) => {
      if (!file.includes("/reports/memory-")) return;
      fault.write = undefined;
      await k.store.recall("o/a", ["zuke"]);
    };
    await k.klyro("memory-digest");
    expect((await k.state()).repos["o/a"]?.recalls).toBe(3);
    k.clock.advance(HOUR);
    await k.configure({ memoryDigest: { minActivity: 1 } });
    await k.klyro("memory-digest");
    expect(await k.report()).toContain("0 added, 0 retired, 1 recall.");
  });

  it("skips and counts files it cannot read, never rewriting them", async () => {
    const k = await setup();
    const one = await k.broken("o/x");
    const two = await k.broken("o/y");
    const before = await readFile(one, "utf8");
    expect(await k.klyro("memory-digest")).toBe("memory digest: no readable repo memory; 2 memory files could not be read\n");
    expect(await k.reports()).toEqual([]);
    expect(k.io.fails).toBe(0);
    expect(await readFile(one, "utf8")).toBe(before);

    await k.writeMemory("o/a", added(3));
    expect(await k.klyro("memory-digest")).toMatch(/memory digest: wrote .* for 1 repo; 2 memory files could not be read\n$/);
    expect(await readFile(two, "utf8")).toBe("{ not json");
  });

  it("ends the line with one unreadable file in the singular", async () => {
    const k = await setup();
    await k.broken("o/x");
    await k.writeMemory("o/a", added(3));
    expect(await k.klyro("memory-digest")).toMatch(/for 1 repo; 1 memory file could not be read\n$/);
  });

  it("names the repo with the most activity, the first by name on a tie", async () => {
    const k = await setup();
    await k.writeMemory("o/b", added(2));
    await k.writeMemory("o/a", added(2, 10));
    expect(await k.klyro("memory-digest")).toBe("memory digest: no repo reached 3 (most activity: 2 in o/a)\n");
    expect(await k.reports()).toEqual([]);
  });

  it("fails when the memory folder cannot be listed", async () => {
    const k = await setup();
    await k.writeMemory("o/a", added(3));
    const root = join(k.paths.stateDir, "memory");
    fault.readdir = (dir) => {
      if (dir === root) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    };
    await expect(k.klyro("memory-digest")).rejects.toThrow(/^memory digest: /);
  });

  it("skips a repo whose facts cannot be read for any reason", async () => {
    const k = await setup();
    await k.writeMemory("o/a", added(3));
    await k.writeMemory("o/b", added(3, 10));
    const real = MemoryStore.prototype.facts;
    vi.spyOn(MemoryStore.prototype, "facts").mockImplementation(async function (this: MemoryStore, repo: string) {
      if (repo === "o/b") throw new Error("boom");
      return real.call(this, repo);
    });
    expect(await k.klyro("memory-digest")).toMatch(/for 1 repo; 1 memory file could not be read\n$/);
    expect(await k.report()).toContain("## o/a");
  });

  it("ignores entries that are not memory files", async () => {
    const k = await setup();
    await k.writeMemory("o/a", added(3));
    await writeFile(join(k.paths.stateDir, "memory", "o", "notes.txt"), "x");
    await mkdir(join(k.paths.stateDir, "memory", "o", "sub"), { recursive: true });
    await writeFile(join(k.paths.stateDir, "memory", "memory.lock"), "");
    const out = await k.klyro("memory-digest");
    expect(out).not.toContain("could not be read");
    expect(out).toContain("for 1 repo\n");
  });

  it("exits 0 on every line that is not an error", async () => {
    const k = await setup();
    expect(await k.klyro("memory-digest")).toBe("memory digest: no repo memory\n");
    expect(await k.klyro("memory-digest", "--if-due")).toBe("memory digest: no repo memory\n");
    expect(await k.klyro("memory-digest", "--if-due")).toBe("memory digest: already checked today\n");
    await k.configure({ memoryDigest: { at: "13:00" } });
    await k.setState({});
    expect(await k.klyro("memory-digest", "--if-due")).toBe("memory digest: not due before 13:00\n");
    await k.writeMemory("o/a", added(2));
    await k.configure({ memoryDigest: { enabled: false, minActivity: 1 } });
    const stateBefore = await readFile(k.stateFile, "utf8");
    expect(await k.klyro("memory-digest")).toBe("memory digest: memoryDigest.enabled is off\n");
    expect(await k.reports()).toEqual([]);
    expect(await readFile(k.stateFile, "utf8")).toBe(stateBefore);
    await k.configure({});
    expect(await k.klyro("memory-digest")).toMatch(/no repo reached 3/);
    await k.writeMemory("o/a", added(3));
    expect(await k.klyro("memory-digest")).toMatch(/wrote .* for 1 repo\n$/);
    await k.broken("o/a");
    expect(await k.klyro("memory-digest")).toMatch(/no readable repo memory/);
    expect(k.io.fails).toBe(0);
    expect(k.runner.calls).toEqual([]);
  });

  it("dates lines in UTC and the file in local time", async () => {
    const k = await setup({ timeZone: "Europe/Sofia" });
    k.clock.time = Date.parse("2026-12-09T23:45:00Z");
    await k.writeMemory("o/a", added(3, 1, "2026-12-09T23:30:00.000Z"));
    await k.klyro("memory-digest");
    const text = await k.report("2026-12-10");
    expect(text).toContain('added     M-000001  2026-12-09  "w1"');
  });

  it("sets checkedOn only with --if-due", async () => {
    const k = await setup();
    await k.setState({});
    await k.writeMemory("o/a", added(3));
    expect(await k.klyro("memory-digest")).toMatch(/wrote .*memory-2026-12-10\.md for 1 repo/);
    expect(await k.report()).toContain("## o/a");
    expect((await k.state()).checkedOn).toBeNull();

    const fresh = await setup();
    await fresh.writeMemory("o/a", added(3));
    expect(await fresh.klyro("memory-digest", "--if-due")).toMatch(/wrote .*memory-2026-12-10\.md for 1 repo/);
    expect((await fresh.state()).checkedOn).toBe("2026-12-10");
  });

  it("refuses a state file that fails its schema or does not parse, and leaves it as it is", async () => {
    const k = await setup();
    const bad = JSON.stringify({ version: 2, checkedOn: null, repos: {} });
    await writeFile(k.stateFile, bad);
    await k.writeMemory("o/a", added(3));
    await expect(k.klyro("memory-digest")).rejects.toThrow(`memory digest: ${k.stateFile} cannot be read; fix it or move it away`);
    expect(await readFile(k.stateFile, "utf8")).toBe(bad);
    await writeFile(k.stateFile, "{ nope");
    await expect(k.klyro("memory-digest")).rejects.toThrow(`memory digest: ${k.stateFile} cannot be read; fix it or move it away`);
    expect(await readFile(k.stateFile, "utf8")).toBe("{ nope");
  });

  it("with no memory, still checks once a day and runs retention", async () => {
    const k = await setup();
    await mkdir(join(k.paths.stateDir, "reports"), { recursive: true });
    await writeFile(join(k.paths.stateDir, "reports", "memory-2026-11-25.md"), "old");
    expect(await k.klyro("memory-digest", "--if-due")).toBe("memory digest: no repo memory\n");
    expect((await k.state()).checkedOn).toBe("2026-12-10");
    expect(await k.reports()).toEqual([]);
    expect(await k.klyro("memory-digest", "--if-due")).toBe("memory digest: already checked today\n");
  });

  it("with no readable memory, still checks once a day and runs retention", async () => {
    const k = await setup();
    await k.broken("o/x");
    await k.broken("o/y");
    await mkdir(join(k.paths.stateDir, "reports"), { recursive: true });
    await writeFile(join(k.paths.stateDir, "reports", "memory-2026-11-25.md"), "old");
    expect(await k.klyro("memory-digest", "--if-due")).toBe("memory digest: no readable repo memory; 2 memory files could not be read\n");
    expect((await k.state()).checkedOn).toBe("2026-12-10");
    expect(await k.reports()).toEqual([]);
    expect(await k.klyro("memory-digest", "--if-due")).toBe("memory digest: already checked today\n");
  });

  it("below the threshold with --if-due, writes no report and sets checkedOn", async () => {
    const k = await setup();
    await k.writeMemory("o/a", added(1));
    expect(await k.klyro("memory-digest", "--if-due")).toBe("memory digest: no repo reached 3 (most activity: 1 in o/a)\n");
    expect(await k.reports()).toEqual([]);
    expect((await k.state()).checkedOn).toBe("2026-12-10");
  });

  it("is due by the owner's time zone", async () => {
    const k = await setup({ timeZone: "Asia/Tokyo" });
    await k.writeMemory("o/a", added(3));
    k.clock.time = Date.parse("2026-12-09T23:30:00Z");
    expect(await k.klyro("memory-digest", "--if-due")).toBe("memory digest: not due before 09:00\n");
    expect(await k.reports()).toEqual([]);
    k.clock.time = Date.parse("2026-12-10T00:30:00Z");
    expect(await k.klyro("memory-digest", "--if-due")).toMatch(/memory-2026-12-10\.md for 1 repo/);
    expect((await k.state()).checkedOn).toBe("2026-12-10");
  });

  it("orders repos by name, added lines newest first, then retired lines newest first", async () => {
    const k = await setup();
    await k.writeMemory("o/b", added(3, 30));
    await k.writeMemory("o/a", [
      fact(1, "ten", "2026-12-09T10:00:00.000Z"),
      fact(2, "twelve", "2026-12-09T12:00:00.000Z"),
      fact(3, "eleven", "2026-12-09T11:00:00.000Z"),
      fact(4, "r-old", "2026-12-01T00:00:00.000Z", { retired: { at: "2026-12-09T08:00:00.000Z", by: "w", reason: "x" } }),
      fact(5, "r-new", "2026-12-01T00:00:00.000Z", { retired: { at: "2026-12-09T09:00:00.000Z", by: "w", reason: "x" } }),
    ]);
    await k.setState({ "o/a": { sentAt: "2026-12-05T00:00:00.000Z", recalls: 0 } });
    await k.klyro("memory-digest");
    const text = await k.report();
    expect(text.indexOf("## o/a")).toBeLessThan(text.indexOf("## o/b"));
    const facts = text
      .slice(text.indexOf("## o/a"), text.indexOf("## o/b"))
      .split("\n")
      .filter((l) => /^(added|retired) /.test(l))
      .map((l) => l.split("  ").at(-1));
    expect(facts).toEqual(['"twelve"', '"eleven"', '"ten"', '"r-new"', '"r-old"']);
  });

  it("says there are no facts to list when the recalls are on retired facts only", async () => {
    const k = await setup();
    await k.setState({ "o/a": { sentAt: "2026-12-09T00:00:00.000Z", recalls: 0 } });
    await k.writeMemory("o/a", [
      fact(1, "gone", "2026-12-01T00:00:00.000Z", {
        retired: { at: "2026-12-02T00:00:00.000Z", by: "w", reason: "x" },
        recalled: { count: 3, at: "2026-12-01T12:00:00.000Z" },
      }),
    ]);
    await k.klyro("memory-digest");
    const text = await k.report();
    expect(text.slice(text.indexOf("## o/a"))).toBe("## o/a\n\nSince 2026-12-09 00:00 UTC: 0 added, 0 retired, 3 recalls.\n\nNo facts to list.\n");
  });

  it("leaves every memory file's bytes and mtime unchanged", async () => {
    const k = await setup();
    await k.writeMemory("o/a", added(3));
    const file = memoryFile(k.paths.stateDir, "o/a");
    const [bytes, mtime] = [await readFile(file, "utf8"), (await stat(file)).mtimeMs];
    await k.klyro("memory-digest");
    expect(await readFile(file, "utf8")).toBe(bytes);
    expect((await stat(file)).mtimeMs).toBe(mtime);
  });

  it("keeps memory-digest.json when the report cannot be written, and writes it on the next run", async () => {
    const k = await setup();
    await k.setState({});
    const before = await readFile(k.stateFile, "utf8");
    await k.writeMemory("o/a", added(3));
    fault.write = async (file) => {
      if (file.includes("/reports/memory-")) throw new Error("disk full");
    };
    await expect(k.klyro("memory-digest")).rejects.toThrow(/^memory digest: disk full/);
    expect(await readFile(k.stateFile, "utf8")).toBe(before);
    fault.write = undefined;
    await k.klyro("memory-digest");
    expect((await k.state()).repos["o/a"]?.sentAt).toBe(new Date(NOW).toISOString());
  });

  it("writes the cost line, and the files owner-only", async () => {
    const k = await setup();
    await k.writeMemory("o/a", added(3));
    await k.klyro("memory-digest");
    expect(await k.report()).toContain(`\n${DIGEST_COST}\n`);
    expect((await stat(digestFile(k.paths.stateDir, "2026-12-10"))).mode & 0o777).toBe(0o600);
    expect((await stat(k.stateFile)).mode & 0o777).toBe(0o600);
    expect((await stat(join(k.paths.stateDir, "reports"))).mode & 0o777).toBe(0o700);
  });

  it("escapes control and bidi characters in fact text", async () => {
    const k = await setup({ memoryDigest: { minActivity: 1 } });
    await k.writeMemory("o/a", [fact(1, `a${String.fromCharCode(27)}[2J${String.fromCharCode(0x202e)}b`, "2026-12-10T10:00:00.000Z")]);
    await k.klyro("memory-digest");
    const text = await k.report();
    expect(text).toContain('"a\\u001b[2J\\u202eb"');
    expect(text).not.toContain(String.fromCharCode(27));
    expect(text).not.toContain(String.fromCharCode(0x202e));
  });

  it("quotes labels so they cannot start a heading or close the fence", async () => {
    const k = await setup({ memoryDigest: { minActivity: 1 } });
    await k.writeMemory("o/a", [
      { ...fact(1, "x", "2026-12-10T10:00:00.000Z"), seen: [{ at: "2026-12-10T10:00:00.000Z", by: `w${String.fromCharCode(10)}## o/evil` }] },
      fact(2, "y", "2026-12-01T00:00:00.000Z", { retired: { at: "2026-12-10T10:00:00.000Z", by: `r${String.fromCharCode(96).repeat(7)}`, reason: "z" } }),
    ]);
    await k.writeMemory("o/b", added(3, 10));
    await k.klyro("memory-digest");
    const text = await k.report();
    const lines = text.split("\n");
    expect(lines.some((l) => l.startsWith("## o/evil"))).toBe(false);
    expect(text).toContain('"w\\n## o/evil"');
    const fence = lines.find((l) => /^`{3,}text$/.test(l)) ?? "";
    expect(fence.length - "text".length).toBeGreaterThanOrEqual(8);
    const open = lines.indexOf(fence);
    const close = lines.indexOf(fence.slice(0, -"text".length), open + 1);
    expect(close).toBeGreaterThan(open);
    expect(close).toBeLessThan(lines.indexOf("## o/b"));
  });

  it("escapes a bell in a label", async () => {
    const k = await setup({ memoryDigest: { minActivity: 1 } });
    await k.writeMemory("o/a", [{ ...fact(1, "x", "2026-12-10T10:00:00.000Z"), seen: [{ at: "2026-12-10T10:00:00.000Z", by: `w${String.fromCharCode(7)}` }] }]);
    await k.klyro("memory-digest");
    const text = await k.report();
    expect(text).toContain('"w\\u0007"');
    expect(text).not.toContain(String.fromCharCode(7));
  });

  it("makes the fence one longer than a backtick run in the text", async () => {
    const k = await setup({ memoryDigest: { minActivity: 1 } });
    await k.writeMemory("o/a", [fact(1, "run `````x`````", "2026-12-10T10:00:00.000Z")]);
    await k.klyro("memory-digest");
    expect((await k.report()).split("\n")).toContain("``````text");
  });

  it("keeps a hand-written newline in a fact on one line", async () => {
    const k = await setup({ memoryDigest: { minActivity: 1 } });
    await k.writeMemory("o/a", [fact(1, `x${String.fromCharCode(10)}## o/evil`, "2026-12-10T10:00:00.000Z")]);
    await k.klyro("memory-digest");
    const text = await k.report();
    expect(text.split("\n").some((l) => l.startsWith("## o/evil"))).toBe(false);
    expect(text).toContain('"x\\n## o/evil"');
  });

  it("notes a removal that fails without failing the digest, and removes it on a later run", async () => {
    const k = await setup();
    const old = join(k.paths.stateDir, "reports", "memory-2026-11-25.md");
    await mkdir(join(k.paths.stateDir, "reports"), { recursive: true });
    await writeFile(old, "old");
    await k.writeMemory("o/a", added(3));
    fault.rm = (path) => {
      if (path === old) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    };
    const out = await k.klyro("memory-digest", "--if-due");
    expect(out.trimEnd().split("\n").at(-1)).toBe(
      `memory digest: wrote ${digestFile(k.paths.stateDir, "2026-12-10")} for 1 repo; old digests could not be removed: EACCES: permission denied`,
    );
    expect(k.io.fails).toBe(0);
    expect(await k.report()).toContain("## o/a");
    expect(await k.state()).toMatchObject({ checkedOn: "2026-12-10", repos: { "o/a": { sentAt: new Date(NOW).toISOString() } } });
    expect(await k.reports()).toContain("memory-2026-11-25.md");
    fault.rm = undefined;
    expect(await k.klyro("memory-digest")).toBe("memory digest: no repo reached 3 (most activity: 0 in o/a)\n");
    expect(await k.reports()).not.toContain("memory-2026-11-25.md");
  });

  it("removes only memory digests more than 14 days old, written or not", async () => {
    for (const write of [true, false]) {
      const k = await setup();
      const dir = join(k.paths.stateDir, "reports");
      await mkdir(dir, { recursive: true });
      const names = ["memory-2026-11-25.md", "memory-2026-11-26.md", "memory-2026-02-30.md", "memory-notes.md", "scorecard-2026-11-01.md"];
      for (const name of names) await writeFile(join(dir, name), "x");
      await k.writeMemory("o/a", added(write ? 3 : 1));
      await k.klyro("memory-digest");
      const left = (await k.reports()).sort();
      const expected = [...names.slice(1), ...(write ? ["memory-2026-12-10.md"] : [])].sort();
      expect(left, String(write)).toEqual(expected);
    }
  });
});

describe("klyro daily and the memory digest", () => {
  it("runs the digest as its sixth step, once a day, and keeps going when it fails", async () => {
    const k = await setup({ snapshots: { dir: join((await tempPaths()).stateDir, "snaps") }, selfImprovement: { enabled: false } });
    const daily = async () => {
      const out = await k.klyro("daily");
      return out.trim().split("\n");
    };
    const first = await daily();
    expect(k.io.fails).toBe(0);
    expect(first).toHaveLength(7);
    expect(first[5]).toBe("memory digest: no repo memory");
    expect((await daily())[5]).toBe("memory digest: already checked today");

    k.clock.advance(24 * HOUR);
    await writeFile(k.stateFile, "{ nope");
    const failing = await daily();
    expect(failing).toHaveLength(7);
    expect(failing[0]).toMatch(/^snapshot: /);
    expect(failing[3]).toMatch(/^updates: /);
    expect(failing[5]).toBe(`failed: memory digest: ${k.stateFile} cannot be read; fix it or move it away`);
    expect(k.io.fails).toBe(1);
    expect(await readFile(k.stateFile, "utf8")).toBe("{ nope");
  });

  it("names the memory digest in klyro daily --help", async () => {
    const k = await setup();
    let help = "";
    const program = buildProgram({
      env: {},
      paths: k.paths,
      clock: k.clock,
      run: k.runner.run,
      out: () => undefined,
      fail: () => undefined,
      interactive: async () => 0,
    });
    const daily = program.commands.find((c) => c.name() === "daily");
    help = daily?.helpInformation() ?? "";
    expect(help.replace(/\s+/g, " ")).toContain("What the hourly job runs: today's snapshot, the triage, the weekly scorecard, the release reminder, the memory digest and the SBOMs of the default branches, each only when due");
  });

  it("with memoryDigest.enabled off, the daily step writes nothing", async () => {
    const k = await setup({ memoryDigest: { enabled: false }, selfImprovement: { enabled: false }, snapshots: { dir: join((await tempPaths()).stateDir, "snaps") } });
    await k.writeMemory("o/a", added(3));
    expect((await k.klyro("daily")).trim().split("\n")[5]).toBe("memory digest: memoryDigest.enabled is off");
    expect(await k.reports()).not.toContain("memory-2026-12-10.md");
  });
});

describe("parseDigest", () => {
  const DATE = "2026-12-10";
  const head = [`# Klyro memory digest, ${DATE}`, "", DIGEST_COST, ""];
  const section = (repo: string, body: readonly string[]) => [`## ${repo}`, "", "Since the first fact: 1 added, 0 retired, 0 recalls.", "", ...body];
  const text = (...lines: string[]) => `${lines.join("\n")}\n`;
  const lineError = (t: string) => {
    try {
      parseDigest(t, DATE);
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error("parseDigest did not throw");
  };

  it("reads back what a first run writes", async () => {
    const k = await setup();
    await k.writeMemory("o/a", added(3));
    const b = added(25, 100);
    b[0] = { ...(b[0] as Fact), retired: { at: "2026-12-10T11:00:00.000Z", by: "w2", reason: "stale" } };
    await k.writeMemory("o/b", b);
    await k.klyro("memory-digest");
    const written = await k.report();
    const repos = parseDigest(written, DATE);
    expect(repos.map((r) => r.repo)).toEqual(["o/a", "o/b"]);
    const [a, bRepo] = repos as [MemoryDigestRepo, MemoryDigestRepo];
    expect({ ...a, lines: a.lines.length }).toEqual({ repo: "o/a", since: "the first fact", added: 3, retired: 0, recalls: 0, lines: 3, moreAdded: 0, moreRetired: 0 });
    expect({ ...bRepo, lines: bRepo.lines.length }).toEqual({ repo: "o/b", since: "the first fact", added: 25, retired: 1, recalls: 0, lines: 21, moreAdded: 5, moreRetired: 0 });
    // Each line is the block's own line, as written.
    for (const repo of repos) {
      const after = written.slice(written.indexOf(`## ${repo.repo}\n`));
      const lines = after.split("\n");
      const open = lines.findIndex((l) => /^`{3,}text$/.test(l));
      expect(repo.lines).toEqual(lines.slice(open + 1, open + 1 + repo.lines.length));
      expect(lines[open + 1 + repo.lines.length]).toBe("```");
    }
  });

  it("reads No facts to list. as no lines, a long fence, and blank lines after a section and at the end", () => {
    const fence = "`".repeat(8);
    const repos = parseDigest(
      text(...head, ...section("o/a", ["No facts to list.", "", ""]), ...section("o/b", [`${fence}text`, `a ${"`".repeat(7)} b`, fence, "", "And 2 more retired; klyro recall o/b --all lists them.", ""]), "", ""),
      DATE,
    );
    expect(repos[0]?.lines).toEqual([]);
    expect(repos[1]?.lines).toEqual([`a ${"`".repeat(7)} b`]);
    expect(repos[1]?.moreRetired).toBe(2);
    expect(repos[1]?.moreAdded).toBe(0);
  });

  it("names the line and the rule of each broken file", () => {
    const ok = section("o/a", ["No facts to list."]);
    expect(lineError(text(`# Klyro memory digest, 2026-12-09`, "", DIGEST_COST))).toMatch(/^line 1: /);
    // Lines: 1-4 head, 5-9 o/a, 10 blank, 11 hello.
    expect(lineError(text(...head, ...ok, "", "hello", "", ...section("o/b", ["No facts to list."])))).toMatch(/^line 11: /);
    expect(lineError(text(...head, "## o/a", "", "No facts to list."))).toMatch(/^line 7: /);
    // The file's last line: 10 and 4.
    expect(lineError(text(...head, ...section("o/a", ["```text", "a line"])))).toBe("line 10: facts block not closed");
    expect(lineError(text(...head))).toBe("line 4: no repo section");
    // The second heading is line 11.
    expect(lineError(text(...head, ...ok, "", ...ok))).toBe("line 11: repo heading repeated");
    expect(lineError(text(...head, "## o/a", "", "Since the first fact: 12345678901234567890 added, 0 retired, 0 recalls."))).toBe("line 7: count too large");
  });

  it("names the broken section's heading, not the next one", () => {
    // Lines: 1-4 head, 5-9 o/a, 10 blank, 11 ## o/b, 13 its Since line, 15 ## o/c.
    const broken = ["## o/b", "", "Since the first fact: 1 added, 0 retired, 0 recalls.", ""];
    expect(lineError(text(...head, ...section("o/a", ["No facts to list."]), "", ...broken, ...section("o/c", ["No facts to list."])))).toBe(
      "line 11: section has no facts block",
    );
  });

  it("refuses a second cost line", () => {
    // Lines: 1 title, 3 the cost line, 5 the second one.
    expect(lineError(text(`# Klyro memory digest, ${DATE}`, "", DIGEST_COST, "", DIGEST_COST, "", ...section("o/a", ["No facts to list."])))).toBe("line 5: cost line repeated");
  });

  it("refuses a first section with no cost line before it", () => {
    // Lines: 1 title, 3 ## o/a.
    expect(lineError(text(`# Klyro memory digest, ${DATE}`, "", ...section("o/a", ["No facts to list."])))).toBe("line 3: no cost line before the first section");
  });

  it("refuses an And line that names another repo", () => {
    // Lines: 5 ## o/a, 9 No facts to list., 11 the And line.
    const body = ["No facts to list.", "", "And 2 more added; klyro recall o/b --all lists them."];
    expect(lineError(text(...head, ...section("o/a", body)))).toBe("line 11: And line names another repo");
    expect(parseDigest(text(...head, ...section("o/a", ["No facts to list.", "", "And 2 more added; klyro recall o/a --all lists them."])), DATE)[0]?.moreAdded).toBe(2);
  });

  it("never puts the file's text in its error", () => {
    const message = lineError(text("SECRET-LINE", "", DIGEST_COST));
    expect(message).toMatch(/^line 1: /);
    expect(message).not.toContain("SECRET-LINE");
  });
});

describe("latestDigest", () => {
  it("picks the newest real calendar date and ignores other names", async () => {
    const paths = await tempPaths();
    const dir = join(paths.stateDir, "reports");
    expect(await latestDigest(paths.stateDir)).toBeUndefined();
    await mkdir(dir, { recursive: true });
    for (const name of ["memory-2026-12-08.md", "memory-2026-12-10.md", "memory-2026-02-30.md", "memory-notes.md", "scorecard-2026-12-11.md"]) await writeFile(join(dir, name), "x");
    expect(await latestDigest(paths.stateDir)).toEqual({ file: join(dir, "memory-2026-12-10.md"), date: "2026-12-10" });
    expect(digestDate("memory-2026-02-30.md")).toBeUndefined();
  });
});
