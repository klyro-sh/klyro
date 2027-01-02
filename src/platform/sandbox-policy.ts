import type { spawn } from "node:child_process";
import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { After } from "../clock.js";
import { resolvePaths } from "../paths.js";
import { isProtectedPath, protectedReadPathsFor } from "../sessions/protected-paths.js";
import { safeText } from "../text.js";
import { KLYRO_ROOT, nodeLibraries } from "./sandbox-own-programs.js";

/** What a caller of ./process-sandbox.ts names, and the checks of it before anything starts. */

/**
 * What the program inside may do. Every file, network address and, on macOS,
 * program start this does not name is refused, but for the system's own
 * programs and libraries, which are always readable. The sandbox bounds
 * nothing else: no memory, processor time or number of processes.
 *
 * On Linux `execute` does not limit what starts, since bubblewrap has no rule
 * for that. The program can start anything in the system folders and any file
 * in a `read` or `write` folder, also one it wrote, and Klyro's Node when
 * `services` names one or beside a server. All of it stays in the same sandbox
 * for files and network. The program can also listen on any port of its own
 * empty network, which nobody outside reaches, and reach a Unix socket that
 * lies in a `read` or `write` folder.
 *
 * On macOS `startAny` lets it start, beside `execute`, every program in the
 * system's program folders and in the `read` and `write` entries.
 */
export interface SandboxPolicy {
  /** Files and folders the program may read, with what is in them. None may be or lie in a `write` folder. */
  readonly read: readonly string[];
  /** Folders it may read and write. One may lie in a `read` folder. */
  readonly write: readonly string[];
  /**
   * Files and folders in a `write` folder that it may read but not change, with what is in them. It can neither rename nor remove a folder
   * between one of them and the outermost `write` folder that holds it. Each must exist, be reached without a link inside that folder and, as a
   * file, have one hard link; a file in such a folder that has a second name in a `write` folder can be changed by that name.
   *
   * On Linux the rule on a path ends when a program outside the sandbox replaces or removes that path, or a folder in between, during the run:
   * the kernel then takes the mount away. So name only paths that nothing outside replaces while the program runs, or the folder that holds
   * them. On macOS the rules go by the name and stay.
   */
  readonly readOnly?: readonly string[];
  /**
   * The program files it may start, itself included. On Linux they are only made readable; see above.
   * A run with a server needs Klyro's Node (`process.execPath`) here too, on both systems, so that one policy works on both.
   */
  readonly execute: readonly string[];
  /**
   * It may also start every program in the system's program folders and in `read` and `write`, one it wrote included, in the same sandbox.
   * Linux allows that without it. A program with the setuid bit, such as `sudo`, does not start on macOS.
   */
  readonly startAny?: boolean;
  /**
   * The services of Klyro's it may connect to, each always at 127.0.0.1 and
   * its `port`. The caller listens there on macOS, and on the Unix socket
   * `socket` on Linux; macOS ignores `socket`. No two share a port or, on
   * Linux, a socket. Both show in the process list, so neither may be a secret.
   */
  readonly services?: readonly { readonly port: number; readonly socket: string }[];
  /** One port on 127.0.0.1, none of a service's, it may listen on and connect to. On macOS any program of this machine can connect to it. */
  readonly ownPort?: number;
}

export interface SandboxedCall {
  /** One of the policy's `execute`. */
  readonly program: string;
  /** Shown in the process list, so never a secret. */
  readonly args: readonly string[];
  /** Inside a folder of `read` or `write`. */
  readonly cwd: string;
  /**
   * All the program gets, but for `PWD`, which `bwrap` sets on Linux, and `__CF_USER_TEXT_ENCODING`, which macOS adds in a run with a server. The sandbox's own program starts with it too,
   * so a name for the loader is refused: `LD_…` on Linux, and `DYLD_…` on macOS, which the system would drop.
   */
  readonly env: Readonly<Record<string, string>>;
  /** Written to standard input, which is then closed; closed from the start without it. */
  readonly input?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Most bytes the program may print to stdout, and to stderr. A whole number of MB, since the error text names it in MB. */
  readonly maxOutputBytes?: number;
}

/** The server of `runSandboxedWithServer`. It gets the call's `cwd` and `env` and an empty standard input, and nothing it prints reaches the caller. */
export interface SandboxedServer {
  /** One of the policy's `execute`. */
  readonly program: string;
  /** Shown in the process list, so never a secret. */
  readonly args: readonly string[];
  /**
   * A whole line the server prints to its standard output once it answers: 1 to 1,024 characters, no line break.
   * Shown in the process list, so never a secret.
   */
  readonly readyLine: string;
  /** How long that may take: a whole number from 1 to 60,000, 20 seconds without it. The call's `timeoutMs` runs at the same time. */
  readonly readyMs?: number;
}

export interface SandboxedRun {
  /**
   * The program's own; 128 plus the number for a signal, 124 at the time limit, 1 on an abort or too much output, 127 when the sandbox's own program is missing.
   * With a server also 126 when that failed, and 127 when the program did not start.
   */
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

/** One of the check's listeners. */
export interface SandboxListener {
  /** 0 on a Unix socket. */
  readonly port: number;
  /** Connects from this process. Rejects unless the listener answers. */
  reach(): Promise<void>;
  /** How many connections it has seen, those of `reach` included. */
  connections(): number;
  close(): Promise<void>;
}

/** What a test replaces. */
export interface SandboxDeps {
  readonly spawn?: typeof spawn;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  readonly after?: After;
  /** Listens on the Unix socket, or on a free port of 127.0.0.1 without one, and greets each connection with `greeting`, `klyro` without it. */
  readonly listen?: (socket?: string, greeting?: string) => Promise<SandboxListener>;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly stateDir?: string;
  readonly configDir?: string;
  /** Klyro's own `PATH`, where `bwrap` is looked up. */
  readonly path?: string | undefined;
}

/** The second name of the owner's files on macOS. */
export const DATA_VOLUME = "/System/Volumes/Data";

/** A policy and call that passed every check, with real paths only. */
export interface Checked {
  readonly platform: "darwin" | "linux";
  /** `folder`: with what is in it. */
  readonly read: readonly { readonly path: string; readonly folder: boolean }[];
  readonly write: readonly string[];
  /** None lies in another. */
  readonly readOnly: readonly string[];
  /** The folders below the outermost `write` folder and above a `readOnly` path, which must stay where they are. Some may be `write` folders. */
  readonly between: readonly string[];
  readonly execute: readonly string[];
  readonly startAny: boolean;
  /** Empty without one. `socket` is the real path on Linux and empty on macOS. */
  readonly services: NonNullable<SandboxPolicy["services"]>;
  readonly ownPort: number | undefined;
  readonly program: string;
  readonly cwd: string;
}

const DEFAULT_READY_MS = 20_000;
const MAX_READY_MS = 60_000;
const MAX_READY_LINE = 1_024;

/** The checks of a server, with the policy as `checked` gave it: its program by its real path, and `readyMs` filled in. */
export async function checkedServer(server: SandboxedServer, call: SandboxedCall, policy: Checked): Promise<Pick<Required<SandboxedServer>, "program" | "readyLine" | "readyMs">> {
  const { readyLine, readyMs = DEFAULT_READY_MS } = server;
  if (readyLine.length < 1 || readyLine.length > MAX_READY_LINE || /[\n\r]/.test(readyLine)) {
    throw new Error(`The sandbox's readyLine is not one line of 1 to ${MAX_READY_LINE} characters`);
  }
  if (!Number.isInteger(readyMs) || readyMs < 1 || readyMs > MAX_READY_MS) throw new Error(`The sandbox's readyMs is not a whole number from 1 to ${MAX_READY_MS}`);
  // As JSON a NUL would get past Klyro's own start of the sandbox, which refuses one.
  if ([...server.args, ...call.args].some((arg) => arg.includes("\0"))) throw new Error("An argument of the sandbox's server or program holds a NUL");
  const program = isAbsolute(server.program) ? await realpath(server.program).catch(() => undefined) : undefined;
  if (program === undefined || !policy.execute.includes(program)) throw new Error(`The sandbox's server program ${safeText(server.program)} is not in execute`);
  return { program, readyLine, readyMs };
}

/** The parts of a path; a slash at its end, with which the system would follow a link, makes none. */
const partsOf = (path: string) => path.split("/").filter((part) => part !== "" && part !== ".");

/** Whether the system follows a link that lies in a folder `inside` names, on the way to a path that exists. Takes each link of a chain by itself. */
async function followsLink(path: string, inside: (folder: string) => boolean): Promise<boolean> {
  // Always a real path, since each link is followed before the next part.
  let at = "/";
  const rest = partsOf(path);
  for (let part = rest.shift(); part !== undefined; part = rest.shift()) {
    const next = join(at, part);
    if (!(await lstat(next)).isSymbolicLink()) {
      at = next;
      continue;
    }
    if (inside(at)) return true;
    const target = await readlink(next);
    if (isAbsolute(target)) at = "/";
    rest.unshift(...partsOf(target));
  }
  return false;
}

/**
 * Why the way to a `readOnly` path, as the caller gave it, does not do; undefined when it does. The program could replace a link in a
 * `write` folder, and the rule would be on what it led to.
 */
async function unsafeWay(given: string, outermost: string, writable: (folder: string) => boolean): Promise<string | undefined> {
  const parts = partsOf(given);
  if (parts.includes("..")) return "holds a `..`";
  const reachedByLink = "is a link or is reached through one";
  if (await followsLink(given, writable)) return reachedByLink;
  // A link to the outermost folder or above it is fine, such as /tmp on macOS; one that leads into it is not.
  for (let at = `/${parts.join("/")}`; at !== "/"; at = dirname(at)) {
    if ((await realpath(at)) === outermost) return undefined;
    if ((await lstat(at)).isSymbolicLink()) return reachedByLink;
  }
  return "is not reached through its write folder";
}

export async function checked(policy: SandboxPolicy, call: SandboxedCall, deps: SandboxDeps): Promise<Checked> {
  const { platform = process.platform, home = homedir() } = deps;
  if (platform !== "darwin" && platform !== "linux") throw new Error(`Klyro has no sandbox for ${platform}`);
  const loader = Object.keys(call.env).find((name) => name.startsWith(platform === "darwin" ? "DYLD_" : "LD_"));
  if (loader !== undefined) throw new Error(`The sandbox's env may not set ${safeText(loader)}`);
  const bad = (setting: string, path: string, why: string) => new Error(`The sandbox's ${setting} ${safeText(path)} ${why}`);
  // It ignores letter case and the data volume's name on macOS, as the disk does.
  const within = (path: string, folders: readonly string[]) => isProtectedPath(path, folders, platform);

  const real = async (setting: string, path: string) => {
    if (!isAbsolute(path)) throw bad(setting, path, "is not an absolute path");
    const breaks = (text: string) => /[\n\r\0]/.test(text);
    if (breaks(path)) throw bad(setting, path, "holds a line break or a NUL");
    try {
      const name = await realpath(path);
      if (!breaks(name)) return { path: name, info: await stat(name) };
    } catch {
      throw bad(setting, path, "does not exist or cannot be opened");
    }
    throw bad(setting, path, "leads to a name that holds a line break");
  };

  const read = await Promise.all(policy.read.map((path) => real("read", path)));
  const write = await Promise.all(policy.write.map((path) => real("write", path)));
  const readOnly = await Promise.all((policy.readOnly ?? []).map((path) => real("readOnly", path)));
  const execute = await Promise.all(policy.execute.map((path) => real("execute", path)));
  const program = (await real("program", call.program)).path;
  const cwd = await real("cwd", call.cwd);
  const writable = write.map((one) => one.path);

  for (const { path, info } of read) {
    if (!info.isFile() && !info.isDirectory()) throw bad("read", path, "is neither a file nor a folder");
    if (within(path, writable)) throw bad("read", path, "is or lies in a write folder");
  }
  for (const { path, info } of write) if (!info.isDirectory()) throw bad("write", path, "is not a folder");
  for (const { path, info } of execute) {
    if (!info.isFile()) throw bad("execute", path, "is not a file");
    if (within(path, writable)) throw bad("execute", path, "lies in a write folder, where the program could replace it");
  }

  const paths = resolvePaths();
  const secrets = await protectedReadPathsFor({ stateDir: deps.stateDir ?? paths.stateDir, configDir: deps.configDir ?? paths.configDir, home });
  const homes = [home, await realpath(home).catch(() => home)];
  for (const [setting, list] of Object.entries({ read, write, readOnly, execute })) {
    for (const { path } of list) {
      if (homes.some((folder) => within(folder, [path]))) throw bad(setting, path, "is or holds the home folder");
      if (within(path, secrets) || secrets.some((secret) => within(secret, [path]))) throw bad(setting, path, "is, holds or lies in a protected path");
      if (platform === "darwin" && within(DATA_VOLUME, [path])) throw bad(setting, path, "is or holds the data volume, which holds the home folder");
      // The sandbox has its own; the machine's would show other processes and devices.
      if (platform === "linux" && within(path, ["/proc", "/dev"])) throw bad(setting, path, "lies in /proc or /dev");
    }
  }

  const between = new Set<string>();
  for (const [index, { path, info }] of readOnly.entries()) {
    const given = policy.readOnly?.[index] ?? path;
    if (!info.isFile() && !info.isDirectory()) throw bad("readOnly", given, "is neither a file nor a folder");
    if (writable.some((folder) => within(folder, [path]))) throw bad("readOnly", given, "is or holds a write folder");
    const holders = writable.filter((folder) => within(path, [folder]));
    const outermost = holders.find((folder) => holders.every((other) => within(other, [folder])));
    if (outermost === undefined) throw bad("readOnly", given, "lies in no write folder");
    // `within` takes both names of the data volume for one, but a rule holds for the name it gives.
    if (!holders.every((folder) => path.startsWith(`${folder}/`))) throw bad("readOnly", given, "and its write folder are named in two ways");
    const why = await unsafeWay(given, outermost, (folder) => within(folder, writable));
    if (why !== undefined) throw bad("readOnly", given, why);
    if (info.isFile() && info.nlink !== 1) throw bad("readOnly", given, "has a second hard link, by which the program could change it");
    for (let folder = dirname(path); folder !== outermost; folder = dirname(folder)) between.add(folder);
  }
  const fixed = [...new Set(readOnly.map((one) => one.path))];
  // By the exact name: where letter case counts, `within` could drop a path that no other one holds.
  const inFixed = (path: string) => fixed.some((other) => path.startsWith(`${other}/`));

  const klyro = await realpath(KLYRO_ROOT);
  const nodeFiles = [await realpath(process.execPath), ...(await nodeLibraries()).map((library) => library.real)];
  for (const path of writable) {
    if (within(path, [klyro]) || [klyro, ...nodeFiles].some((file) => within(file, [path]))) throw bad("write", path, "holds program files of Klyro or its Node");
  }

  const { services: named = [], ownPort } = policy;
  const ports = [...named.map(({ port }) => ["service port", port] as const), ...(ownPort === undefined ? [] : [["ownPort", ownPort] as const])];
  for (const [setting, port] of ports) {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`The sandbox's ${setting} is not a whole number from 1 to 65535`);
  }
  if (new Set(ports.map(([, port]) => port)).size !== ports.length) throw new Error("The sandbox's ports are not all different");
  const services: { readonly port: number; readonly socket: string }[] = [];
  for (const { port, socket } of named) {
    if (platform === "darwin") {
      services.push({ port, socket: "" });
      continue;
    }
    const { path, info } = await real("service socket", socket);
    if (within(path, secrets)) throw bad("service socket", path, "is or lies in a protected path");
    if (!info.isSocket()) throw bad("service socket", path, "is not a Unix socket");
    // The program would reach the wrong service without an error.
    if (services.some((other) => other.socket === path)) throw bad("service socket", path, "is the socket of two services");
    services.push({ port, socket: path });
  }

  if (!execute.some((one) => one.path === program)) throw bad("program", program, "is not in execute");
  const folders = [...read, ...write].filter((one) => one.info.isDirectory()).map((one) => one.path);
  if (!cwd.info.isDirectory() || !within(cwd.path, folders)) throw bad("cwd", cwd.path, "is not inside a read or write folder");

  return {
    platform,
    read: read.map(({ path, info }) => ({ path, folder: info.isDirectory() })),
    write: writable,
    readOnly: fixed.filter((path) => !inFixed(path)),
    between: [...between].filter((folder) => !fixed.includes(folder) && !inFixed(folder)),
    execute: execute.map((one) => one.path),
    startAny: policy.startAny === true,
    services,
    ownPort,
    program,
    cwd: cwd.path,
  };
}
