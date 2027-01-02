import { describe, expect, it } from "vitest";
import type { RunOptions, RunResult } from "../src/exec.js";
import { type ComputerSystem, readComputer } from "../src/platform/computer.js";

/** What the clerk reads of the computer (klyro-sh/klyro#1108), with fake programs and values for both systems. */

const SYSCTL = "/usr/sbin/sysctl";
const TIMED_OUT = { code: 124, stderr: "timed out after 5000 ms" };
const STATE = "/state/klyro";

interface Call {
  readonly program: string;
  readonly args: readonly string[];
  readonly options: RunOptions | undefined;
}

interface Given {
  readonly platform?: NodeJS.Platform;
  /** What `sysctl` answers; normal pressure when left out. */
  readonly pressure?: Partial<RunResult>;
  readonly meminfo?: string;
  /** What `ps` prints, or how it fails. */
  readonly ps?: string | Partial<RunResult>;
  readonly system?: Partial<ComputerSystem>;
  readonly env?: Record<string, string>;
}

const meminfo = (total: number, available: number) => `MemTotal:       ${total} kB\nMemFree:          12 kB\nMemAvailable:   ${available} kB\nBuffers:           3 kB\n`;

/** A computer with nothing wrong, but for what is given. */
async function read(given: Given = {}) {
  const calls: Call[] = [];
  const folders: string[] = [];
  const run = async (program: string, args: readonly string[], options?: RunOptions): Promise<RunResult> => {
    calls.push({ program, args, options });
    const ps = typeof given.ps === "string" ? { stdout: given.ps } : given.ps;
    return { code: 0, stdout: "", stderr: "", ...(program === SYSCTL ? (given.pressure ?? { stdout: "1\n" }) : ps) };
  };
  const system: ComputerSystem = {
    platform: given.platform ?? "darwin",
    meminfo: async () => {
      if (given.meminfo === undefined) throw new Error("ENOENT");
      return given.meminfo;
    },
    disk: async (folder) => {
      folders.push(folder);
      return { bavail: 5_000_000, bsize: 4096 };
    },
    loads: () => [99, 99, 1],
    cores: () => 4,
    ...given.system,
  };
  const reading = await readComputer({ run, env: given.env ?? { PATH: "/bin" }, stateDir: STATE }, system);
  return { reading, calls, folders, ps: calls.filter((c) => c.program !== SYSCTL) };
}

const PRESSED = { stdout: "2\n" };
const OVERLOADED = { loads: () => [0, 0, 9] };

describe("memory", () => {
  it.each([
    ["1", { stdout: "1\n" }, false],
    ["2", { stdout: "2\n" }, true],
    ["4", { stdout: "4\n" }, true],
    ["an unknown number", { stdout: "3\n" }, undefined],
    ["0", { stdout: "0\n" }, undefined],
    ["more than the number", { stdout: "1 2\n" }, undefined],
    ["no output", { stdout: "" }, undefined],
    ["a failed sysctl", { code: 1, stdout: "2\n", stderr: "unknown oid" }, undefined],
    ["a timed-out sysctl", { ...TIMED_OUT, stdout: "2\n" }, undefined],
  ])("on macOS with %s", async (_what, pressure, short) => {
    const { reading, calls } = await read({ pressure });
    expect(reading.memoryShort).toBe(short);
    expect(calls[0]).toEqual({ program: SYSCTL, args: ["-n", "kern.memorystatus_vm_pressure_level"], options: { timeoutMs: 5000 } });
  });

  it.each([
    ["just below 10%", meminfo(16_000_000, 1_599_999), true],
    ["at 10%", meminfo(16_000_000, 1_600_000), false],
    ["no memory available", meminfo(16_000_000, 0), true],
    ["no MemAvailable line", "MemTotal: 16000000 kB\nMemFree: 5 kB\n", undefined],
    ["no MemTotal line", "MemAvailable: 5 kB\n", undefined],
    ["a MemTotal of 0", meminfo(0, 0), undefined],
    ["no file", undefined, undefined],
  ])("on Linux with %s", async (_what, text, short) => {
    const { reading, calls } = await read({ platform: "linux", ...(text !== undefined ? { meminfo: text } : {}) });
    expect(reading.memoryShort).toBe(short);
    expect(calls.map((c) => c.program)).not.toContain(SYSCTL);
  });
});

describe("disk and load", () => {
  it("is short of disk below 10 GB on the file system of the state folder, and not at 10 GB", async () => {
    const free = (bavail: number) => read({ system: { disk: async () => ({ bavail, bsize: 1000 }) } });
    expect((await free(9_999_999)).reading.diskShort).toBe(true);
    expect((await free(10_000_000)).reading.diskShort).toBe(false);
    expect((await read()).folders).toEqual([STATE]);
  });

  it("is overloaded above a 15-minute load of 2 for each core, and not at 2", async () => {
    const load = (of: number) => read({ system: { loads: () => [99, 99, of], cores: () => 4 } });
    expect((await load(8)).reading.overloaded).toBe(false);
    expect((await load(8.01)).reading.overloaded).toBe(true);
    expect((await read({ system: { loads: () => [] } })).reading.overloaded).toBeUndefined();
  });

  it("leaves the other readings as they are when one of them throws", async () => {
    const fails = () => {
      throw new Error("no");
    };
    const noDisk = await read({ pressure: PRESSED, system: { ...OVERLOADED, disk: async () => fails() } });
    expect(noDisk.reading).toMatchObject({ memoryShort: true, diskShort: undefined, overloaded: true });
    const noLoad = await read({ pressure: PRESSED, system: { loads: fails } });
    expect(noLoad.reading).toMatchObject({ memoryShort: true, diskShort: false, overloaded: undefined });
  });
});

describe("the process", () => {
  const both = (ps: string | Partial<RunResult>, over: Given = {}) => read({ pressure: PRESSED, system: OVERLOADED, ps, ...over });
  const names = async (ps: string | Partial<RunResult>) => {
    const { memoryProcess, cpuProcess } = (await both(ps)).reading;
    return [memoryProcess, cpuProcess];
  };

  it("is looked for only when memory is short or the computer is overloaded, and then once", async () => {
    expect((await read({ system: { disk: async () => ({ bavail: 1, bsize: 1 }) } })).ps).toEqual([]);
    expect((await read({ pressure: { code: 1 }, system: { loads: () => [] } })).ps).toEqual([]);
    expect((await both("1.0 10 node\n")).ps).toHaveLength(1);
    const memory = await read({ pressure: PRESSED, ps: "1.0 10 node\n" });
    expect(memory.ps).toHaveLength(1);
    expect(memory.reading).toMatchObject({ memoryProcess: "node" });
    expect(memory.reading.cpuProcess).toBeUndefined();
    const load = await read({ system: OVERLOADED, ps: "1.0 10 node\n" });
    expect(load.ps).toHaveLength(1);
    expect(load.reading).toMatchObject({ cpuProcess: "node" });
    expect(load.reading.memoryProcess).toBeUndefined();
  });

  it("asks ps for names and never for arguments, in the C locale, for at most 5 seconds", async () => {
    const env = { PATH: "/bin", LC_ALL: "de_DE.UTF-8" };
    const options = { timeoutMs: 5000, env: { PATH: "/bin", LC_ALL: "C" } };
    const mac = await both("", { env });
    expect(mac.ps).toEqual([{ program: "/bin/ps", args: ["-Aceo", "pcpu=,rss=,comm="], options }]);
    const linux = await both("", { env, platform: "linux", meminfo: meminfo(100, 1) });
    expect(linux.calls).toEqual([{ program: "ps", args: ["-eo", "pcpu=,rss=,comm="], options }]);
  });

  it("is the name whose processes use the most together, one for memory and one for CPU time", async () => {
    expect(await names(" 90.0   500 Xcode\n  1.0   300 node\n  0.5   300 node\n")).toEqual(["node", "Xcode"]);
    expect(await names("  60.0   500 Google Chrome\n 40.0  10 node\n 40.5 10 node\n")).toEqual(["Google Chrome", "node"]);
  });

  it("has no name when ps fails, and the readings stay", async () => {
    for (const ps of [{ code: 1, stdout: "1.0 10 node\n" }, { ...TIMED_OUT, stdout: "1.0 10 node\n" }]) {
      const { reading } = await both(ps);
      expect(reading).toEqual({ memoryShort: true, diskShort: false, overloaded: true });
    }
  });

  it.each([
    ["empty", ""],
    ["longer than 40 characters", "a".repeat(41)],
    ["with a <", "a<b>"],
    ["with a /", "kworker/0:1"],
    ["with a :", "a:b"],
    ["with a character outside ASCII", "nöde"],
    ["with a carriage return", "node\r"],
    ["with a line separator", "node\u2028x"],
  ])("has no name, and not the next one, when the top one is %s", async (_what, name) => {
    expect(await names(`99.0 9000 ${name}\n1.0 10 node\n`)).toEqual([undefined, undefined]);
  });

  it("takes two numbers alone as an empty name, and skips any other line that does not parse", async () => {
    expect(await names("99.0 9000\n1.0 10 node\n")).toEqual([undefined, undefined]);
    expect(await names(`99,0 9000 top\n-5 9000 top\nx 9000 top\n9000 top\n\n1.0 10 ${"a".repeat(40)}\n`)).toEqual(["a".repeat(40), "a".repeat(40)]);
  });

  it("judges each line of a name with a line break on its own", async () => {
    expect(await names("99.0 9000 first\nsecond\n1.0 10 node\n")).toEqual(["first", "first"]);
    expect(await names("9.0 900 first\n99.0 9000 second\n1.0 10 node\n")).toEqual(["second", "second"]);
  });
});
