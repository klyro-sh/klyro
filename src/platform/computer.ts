import { readFile, statfs } from "node:fs/promises";
import { availableParallelism, loadavg } from "node:os";
import type { Runner } from "../exec.js";
import type { Env } from "../paths.js";

/*
 * Whether this computer is short of memory or disk, or overloaded (SPEC.md
 * "Signals"). Nothing here throws or prints: what could not be read is
 * undefined. `ps` is asked for the names of processes alone, since their
 * arguments and environment can hold a secret.
 */

/** Linux: memory is short while less than this share of it is available. */
const MIN_MEMORY_PERCENT = 10;
/** Disk is short below this many bytes free. */
const MIN_FREE_BYTES = 10e9;
/** The computer is overloaded above this 15-minute load average for each CPU core. */
const MAX_LOAD_PER_CORE = 2;
const PROGRAM_MS = 5_000;

/** The kernel's memory pressure levels on macOS (normal, warning, critical), and whether memory is short at each. */
const PRESSURE_LEVELS: ReadonlyMap<string, boolean> = new Map([
  ["1", false],
  ["2", true],
  ["4", true],
]);

/** A name of a process that Klyro keeps. Any program chooses its own name, so no other is stored or shown. */
export const PROCESS_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,39}$/;

/** What was read of the computer, each on its own; undefined when it could not be read. */
export interface ComputerReading {
  readonly memoryShort?: boolean | undefined;
  readonly diskShort?: boolean | undefined;
  readonly overloaded?: boolean | undefined;
  /** The process that uses the most memory, read while memory is short. */
  readonly memoryProcess?: string | undefined;
  /** The process that uses the most CPU time, read while the computer is overloaded. */
  readonly cpuProcess?: string | undefined;
}

export interface ComputerDeps {
  readonly run: Runner;
  readonly env: Env;
  /** Klyro's state folder: the disk is the file system that holds it. */
  readonly stateDir: string;
}

/** What is read without a program; tests pass their own. */
export interface ComputerSystem {
  readonly platform: NodeJS.Platform;
  readonly meminfo: () => Promise<string>;
  readonly disk: (folder: string) => Promise<{ readonly bavail: number; readonly bsize: number }>;
  readonly loads: () => readonly number[];
  readonly cores: () => number;
}

const thisComputer: ComputerSystem = {
  platform: process.platform,
  meminfo: () => readFile("/proc/meminfo", "utf8"),
  disk: (folder) => statfs(folder),
  loads: loadavg,
  cores: availableParallelism,
};

export async function readComputer(deps: ComputerDeps, system: ComputerSystem = thisComputer): Promise<ComputerReading> {
  const [memoryShort, diskShort, overloaded] = await Promise.all([
    orUndefined(() => (system.platform === "darwin" ? isPressed(deps.run) : isMemoryLow(system))),
    orUndefined(async () => {
      const { bavail, bsize } = await system.disk(deps.stateDir);
      return bavail * bsize < MIN_FREE_BYTES;
    }),
    orUndefined(async () => {
      const load = system.loads()[2];
      return load === undefined ? undefined : load > MAX_LOAD_PER_CORE * system.cores();
    }),
  ]);
  const reading = { memoryShort, diskShort, overloaded };
  if (memoryShort !== true && overloaded !== true) return reading;
  const processes = (await orUndefined(() => listProcesses(deps, system.platform))) ?? [];
  return {
    ...reading,
    ...(memoryShort === true ? { memoryProcess: topName(processes, "memory") } : {}),
    ...(overloaded === true ? { cpuProcess: topName(processes, "cpu") } : {}),
  };
}

/** What `read` gives, or undefined when it fails. */
async function orUndefined<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch {
    return undefined;
  }
}

async function isPressed(run: Runner): Promise<boolean | undefined> {
  const { code, stdout } = await run("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], { timeoutMs: PROGRAM_MS });
  return code === 0 ? PRESSURE_LEVELS.get(stdout.trim()) : undefined;
}

async function isMemoryLow(system: ComputerSystem): Promise<boolean | undefined> {
  const text = await system.meminfo();
  const kilobytes = (field: string) => Number(new RegExp(`^${field}:\\s+(\\d+) kB$`, "m").exec(text)?.[1] ?? Number.NaN);
  const total = kilobytes("MemTotal");
  const available = kilobytes("MemAvailable");
  if (Number.isNaN(available) || !(total > 0)) return undefined;
  return available * 100 < total * MIN_MEMORY_PERCENT;
}

interface Process {
  readonly cpu: number;
  readonly memory: number;
  readonly name: string;
}

async function listProcesses({ run, env }: ComputerDeps, platform: NodeJS.Platform): Promise<Process[]> {
  const fields = "pcpu=,rss=,comm=";
  const [program, args] = platform === "darwin" ? ["/bin/ps", ["-Aceo", fields]] : ["ps", ["-eo", fields]];
  // Under some locales macOS prints 12,3 for 12.3.
  const { code, stdout } = await run(program, args, { timeoutMs: PROGRAM_MS, env: { ...env, LC_ALL: "C" } });
  if (code !== 0) return [];
  return stdout.split("\n").flatMap((line) => {
    // [^] and not a dot: a name may hold a character that ends a line for a dot, and then it counts as a name to refuse.
    const [, cpu, memory, name = ""] = /^\s*(\d+(?:\.\d+)?)\s+(\d+)(?:\s([^]*))?$/.exec(line) ?? [];
    return cpu === undefined || memory === undefined ? [] : [{ cpu: Number(cpu), memory: Number(memory), name }];
  });
}

/** The name whose processes use the most together; undefined when that name is not one Klyro keeps, with no other in its place. */
function topName(processes: readonly Process[], of: "cpu" | "memory"): string | undefined {
  const sums = new Map<string, number>();
  for (const one of processes) sums.set(one.name, (sums.get(one.name) ?? 0) + one[of]);
  const [top] = [...sums].sort(([, a], [, b]) => b - a);
  return top !== undefined && PROCESS_NAME.test(top[0]) ? top[0] : undefined;
}
