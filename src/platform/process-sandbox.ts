import { spawn as nodeSpawn } from "node:child_process";
import { access, constants as fsConstants, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { constants, homedir, tmpdir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { type After, realAfter } from "../clock.js";
import { tooMuchOutput } from "../exec.js";
import { resolvePaths } from "../paths.js";
import type { SandboxSupport } from "../sessions/os-sandbox.js";
import { isProtectedPath, protectedReadPathsFor } from "../sessions/protected-paths.js";
import { safeText } from "../text.js";
import { type Attempt, DONE, WRITTEN } from "./sandbox-check.js";

/**
 * A sandbox Klyro supplies: runs one program inside the system's own, with
 * Seatbelt on macOS and bubblewrap on Linux (SPEC.md "A sandbox Klyro
 * supplies"). Nothing uses it yet.
 */

/**
 * What the program inside may do. Every file, network address and, on macOS,
 * program start this does not name is refused, but for the system's own
 * programs and libraries, which are always readable. The sandbox bounds
 * nothing else: no memory, processor time or number of processes.
 *
 * On Linux `execute` does not limit what starts, since bubblewrap has no rule
 * for that. The program can start anything in the system folders and any file
 * in a `read` or `write` folder, also one it wrote, and Klyro's Node when
 * `service` is set. All of it stays in the same sandbox for files and
 * network. The program can also listen on any port of its own empty network,
 * which nobody outside reaches, and reach a Unix socket that lies in a `read`
 * or `write` folder.
 */
export interface SandboxPolicy {
  /** Files and folders the program may read, with what is in them. None may be or lie in a `write` folder. */
  readonly read: readonly string[];
  /** Folders it may read and write. One may lie in a `read` folder. */
  readonly write: readonly string[];
  /** The program files it may start, itself included. On Linux they are only made readable; see above. */
  readonly execute: readonly string[];
  /**
   * The one service of Klyro's it may connect to, always at 127.0.0.1 and
   * `port`. The caller listens there on macOS, and on the Unix socket
   * `socket` on Linux; macOS ignores `socket`.
   */
  readonly service?: { readonly port: number; readonly socket: string };
  /** One port on 127.0.0.1 it may listen on and connect to. On macOS any program of this machine can connect to it. */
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
   * All the program gets, but for `PWD`, which `bwrap` sets on Linux. The sandbox's own program starts with it too,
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

export interface SandboxedRun {
  /** The program's own; 128 plus the number for a signal, 124 at the time limit, 1 on an abort or too much output, 127 when the sandbox's own program is missing. */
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
  readonly spawn?: typeof nodeSpawn;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  readonly after?: After;
  /** Listens on the Unix socket, or on a free port of 127.0.0.1 without one. */
  readonly listen?: (socket?: string) => Promise<SandboxListener>;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly stateDir?: string;
  readonly configDir?: string;
  /** Klyro's own `PATH`, where `bwrap` is looked up. */
  readonly path?: string | undefined;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/** How long after the program's end its output may stay open: a process that left the group can hold it. */
const CLOSE_MS = 1_000;
const NOT_FOUND = 127;

// ------------------------------------------------------------------ policy

/** The second name of the owner's files on macOS. */
const DATA_VOLUME = "/System/Volumes/Data";
const LINUX_SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib64"];
const LINUX_ETC = ["ld.so.cache", "ld.so.conf", "ld.so.conf.d", "alternatives", "ssl", "passwd", "group", "nsswitch.conf", "localtime"].map((name) => `/etc/${name}`);
/** The folder that holds `dist` (or `src`), `node_modules` and `plugin`. */
const KLYRO_ROOT = join(import.meta.dirname, "..", "..");

/** A policy and call that passed every check, with real paths only. */
interface Checked {
  readonly platform: "darwin" | "linux";
  /** `folder`: with what is in it. */
  readonly read: readonly { readonly path: string; readonly folder: boolean }[];
  readonly write: readonly string[];
  readonly execute: readonly string[];
  readonly service: SandboxPolicy["service"];
  readonly ownPort: number | undefined;
  readonly program: string;
  readonly cwd: string;
}

async function checked(policy: SandboxPolicy, call: SandboxedCall, deps: SandboxDeps): Promise<Checked> {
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
  for (const [setting, list] of Object.entries({ read, write, execute })) {
    for (const { path } of list) {
      if (homes.some((folder) => within(folder, [path]))) throw bad(setting, path, "is or holds the home folder");
      if (within(path, secrets) || secrets.some((secret) => within(secret, [path]))) throw bad(setting, path, "is, holds or lies in a protected path");
      if (platform === "darwin" && within(DATA_VOLUME, [path])) throw bad(setting, path, "is or holds the data volume, which holds the home folder");
      // The sandbox has its own; the machine's would show other processes and devices.
      if (platform === "linux" && within(path, ["/proc", "/dev"])) throw bad(setting, path, "lies in /proc or /dev");
    }
  }

  const klyro = await realpath(KLYRO_ROOT);
  const nodeFiles = [await realpath(process.execPath), ...(await nodeLibraries()).map((library) => library.real)];
  for (const path of writable) {
    if (within(path, [klyro]) || [klyro, ...nodeFiles].some((file) => within(file, [path]))) throw bad("write", path, "holds program files of Klyro or its Node");
  }

  const { service, ownPort } = policy;
  for (const [setting, port] of [["service port", service?.port], ["ownPort", ownPort]] as const) {
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) throw new Error(`The sandbox's ${setting} is not a whole number from 1 to 65535`);
  }
  if (service !== undefined && service.port === ownPort) throw new Error("The sandbox's service port and ownPort are the same");
  let socket = "";
  if (service !== undefined && platform === "linux") {
    const found = await real("service socket", service.socket);
    if (within(found.path, secrets)) throw bad("service socket", found.path, "is or lies in a protected path");
    if (!found.info.isSocket()) throw bad("service socket", found.path, "is not a Unix socket");
    socket = found.path;
  }

  if (!execute.some((one) => one.path === program)) throw bad("program", program, "is not in execute");
  const folders = [...read, ...write].filter((one) => one.info.isDirectory()).map((one) => one.path);
  if (!cwd.info.isDirectory() || !within(cwd.path, folders)) throw bad("cwd", cwd.path, "is not inside a read or write folder");

  return {
    platform,
    read: read.map(({ path, info }) => ({ path, folder: info.isDirectory() })),
    write: writable,
    execute: execute.map((one) => one.path),
    service: service === undefined ? undefined : { port: service.port, socket },
    ownPort,
    program,
    cwd: cwd.path,
  };
}

// ------------------------------------------------------ Klyro's own programs

/** What one of Klyro's own two programs needs to start, beside the policy. */
interface OwnProgram {
  readonly node: string;
  readonly file: string;
  /** Each library Node loaded from outside the system folders: the name it was loaded by, and its real path. */
  readonly libraries: readonly Library[];
  /** Klyro's package.json. Newer versions of Node stop when they find one they may not read. */
  readonly manifest: string;
}

interface Library {
  readonly name: string;
  readonly real: string;
}

let loaded: Promise<readonly Library[]> | undefined;

/** Read once: Node loads its libraries when it starts. */
const nodeLibraries = () => (loaded ??= readLibraries());

async function readLibraries(): Promise<readonly Library[]> {
  const system = process.platform === "darwin" ? ["/System", "/usr/lib", "/Library/Apple"] : LINUX_SYSTEM;
  // The types do not know this setting. Without it the report looks up the name of every open connection.
  const report = process.report as typeof process.report & { excludeNetwork: boolean };
  const { excludeNetwork } = report;
  report.excludeNetwork = true;
  const { sharedObjects } = report.getReport() as unknown as { sharedObjects: string[] };
  report.excludeNetwork = excludeNetwork;
  const node = await realpath(process.execPath);
  const libraries: Library[] = [];
  for (const name of sharedObjects) {
    // An addon (`.node`) belongs to a package of Klyro's, not to Node.
    if (!isAbsolute(name) || name.endsWith(".node") || isProtectedPath(name, system)) continue;
    const real = await realpath(name).catch(() => undefined);
    if (real !== undefined && real !== node) libraries.push({ name, real });
  }
  return libraries;
}

async function ownProgram(name: "sandbox-inner" | "sandbox-check"): Promise<OwnProgram> {
  return {
    node: await realpath(process.execPath),
    file: await realpath(join(import.meta.dirname, name + extname(import.meta.filename))),
    libraries: await nodeLibraries(),
    manifest: await realpath(join(KLYRO_ROOT, "package.json")),
  };
}

/** Starts one of Klyro's own programs with Node. An OpenSSL settings file that may not be read would stop Node, so it gets an empty one. */
const nodeCommand = (own: OwnProgram, args: readonly string[]) => [own.node, "--openssl-config=/dev/null", own.file, ...args];

// ------------------------------------------------------------------- macOS

/**
 * The arguments of `sandbox-exec`. A path is only ever the value of a `-D`,
 * never part of the profile's text.
 *
 * `system.sb` allows more than the policy names: reading the system's
 * folders, `/private/etc/passwd` and a few files like it, the system's log,
 * and lookups of a few of its services, such as preferences, notifications
 * and user names. The profile adds no rule for name lookup, the Keychain or
 * Apple events, and the check does not try the Keychain. It starts with
 * version 1, since Node did not start under `(version 3)` with
 * `(deny default)` on macOS 27.
 */
function seatbeltArgs(policy: Checked, command: readonly string[], own: OwnProgram | undefined): string[] {
  const values: string[] = [];
  const param = (path: string) => {
    values.push(path);
    return `(param "P${values.length - 1}")`;
  };
  const subpath = (path: string) => `(subpath ${param(path)})`;
  const literal = (path: string) => `(literal ${param(path)})`;
  const { service, ownPort } = policy;
  const readable = policy.read.map(({ path, folder }) => `(allow file-read* ${folder ? subpath(path) : literal(path)})`);
  const writable = policy.write.map(param);
  const profile = [
    "(version 1)",
    "(deny default)",
    '(import "system.sb")',
    // What system.sb opens and this sandbox does not: services of other programs, one that could fetch an address, and the second name of the owner's files.
    '(deny mach-lookup (xpc-service-name-prefix ""))',
    '(deny mach-lookup (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent"))',
    `(deny file-read* file-write* (subpath "${DATA_VOLUME}"))`,
    "(allow process-fork)",
    "(allow signal (target same-sandbox))",
    "(allow file-read-metadata)",
    '(allow file-read* (subpath "/bin") (subpath "/usr/bin"))',
    ...readable,
    ...writable.map((folder) => `(allow file-read* file-write* (subpath ${folder}))`),
    // The folder itself stays: a link in its place would lead Klyro elsewhere after the run.
    ...writable.map((folder) => `(deny file-write-unlink (literal ${folder}))`),
    ...policy.execute.map((path) => {
      const file = literal(path);
      return `(allow process-exec ${file})\n(allow file-read* file-map-executable ${file})`;
    }),
    ...(own === undefined ? [] : [own.node, own.file, own.manifest].map((path) => `(allow file-read* ${literal(path)})`)),
    ...(own?.libraries ?? []).flatMap(({ name, real }) => [...new Set([name, real])]).map((path) => `(allow file-read* file-map-executable ${literal(path)})`),
    ...[service?.port, ownPort].filter((port) => port !== undefined).map((port) => `(allow network-outbound (remote ip "localhost:${port}"))`),
    ...(ownPort === undefined ? [] : [`(allow network-bind network-inbound (local ip "localhost:${ownPort}"))`]),
  ].join("\n");
  return ["-p", profile, ...values.flatMap((value, index) => ["-D", `P${index}=${value}`]), ...command];
}

// ------------------------------------------------------------------- Linux

/** The arguments of `bwrap`. Its `/dev` is its own, in memory. */
function bubblewrapArgs(policy: Checked, command: readonly string[], own: OwnProgram | undefined): string[] {
  const named = [...policy.read.map((one) => one.path), ...policy.write];
  const covered = (path: string) => isProtectedPath(path, named, "linux");
  // By the path inside, so each is mounted once; a folder's own entry in the list wins over the system's.
  const mounts = new Map<string, readonly [kind: string, from: string]>();
  // A mount over a name that a policy's folder already shows could meet a link there.
  for (const path of [...LINUX_SYSTEM, ...LINUX_ETC]) if (!covered(path)) mounts.set(path, ["--ro-bind-try", path]);
  for (const { path } of policy.read) mounts.set(path, ["--ro-bind", path]);
  for (const path of policy.execute) mounts.set(path, ["--ro-bind", path]);
  if (own !== undefined) {
    for (const { name, real } of own.libraries) {
      if (!covered(name)) mounts.set(name, ["--ro-bind", real]);
      mounts.set(real, ["--ro-bind", real]);
    }
    for (const path of [own.node, own.file]) mounts.set(path, ["--ro-bind", path]);
  }
  for (const path of policy.write) mounts.set(path, ["--bind", path]);
  if (policy.service !== undefined) mounts.set(policy.service.socket, ["--ro-bind", policy.service.socket]);
  const depth = (path: string) => path.split("/").length;
  const shallowFirst = [...mounts].sort(([a], [b]) => depth(a) - depth(b));
  return [
    "--unshare-all", "--die-with-parent", "--new-session", "--chdir", policy.cwd, "--proc", "/proc", "--dev", "/dev",
    ...shallowFirst.flatMap(([to, [kind, from]]) => [kind, from, to]),
    // The empty root is otherwise a writable folder in memory.
    "--remount-ro", "/", "--", ...command,
  ];
}

/** `bwrap` on Klyro's `PATH`, by its real path; undefined when it is not there. */
async function findBubblewrap(path: string, writable: readonly string[]): Promise<string | undefined> {
  for (const folder of path.split(delimiter).filter(isAbsolute)) {
    const file = join(folder, "bwrap");
    try {
      await access(file, fsConstants.X_OK);
      const real = await realpath(file);
      if (!(await stat(real)).isFile()) continue;
      if ([file, real].some((name) => isProtectedPath(name, writable, "linux"))) throw new Error("bwrap lies in a write folder of the sandbox, where the program could replace it");
      return real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === undefined) throw error;
    }
  }
  return undefined;
}

// ----------------------------------------------------------------- the run

/**
 * Runs one program in the sandbox. Throws, and starts nothing, when the
 * policy or the call is not one it can hold, or on another system than macOS
 * and Linux. There is no run without a sandbox.
 */
export async function runSandboxed(policy: SandboxPolicy, call: SandboxedCall, deps: SandboxDeps = {}): Promise<SandboxedRun> {
  return run(policy, call, deps, undefined);
}

/** `check`: Klyro's own program that the call starts. */
async function run(policy: SandboxPolicy, call: SandboxedCall, deps: SandboxDeps, check: OwnProgram | undefined): Promise<SandboxedRun> {
  const real = await checked(policy, call, deps);
  const command = [real.program, ...call.args];
  if (real.platform === "darwin") return start("/usr/bin/sandbox-exec", seatbeltArgs(real, command, check), real.cwd, call, deps);

  const bwrap = await findBubblewrap(deps.path ?? process.env.PATH ?? "", real.write);
  if (bwrap === undefined) return { code: NOT_FOUND, stdout: "", stderr: "bwrap: not found", timedOut: false };
  const { service } = real;
  if (service === undefined) return start(bwrap, bubblewrapArgs(real, command, check), real.cwd, call, deps);
  const inner = await ownProgram("sandbox-inner");
  const args = bubblewrapArgs(
    // The check's own file is one more to read.
    check === undefined ? real : { ...real, read: [...real.read, { path: check.file, folder: false }] },
    nodeCommand(inner, [String(service.port), service.socket, ...command]),
    inner,
  );
  return start(bwrap, args, real.cwd, call, deps);
}

/** Starts the sandbox in a process group of its own, which gets SIGKILL when the program ends and when Klyro ends it. */
function start(sandbox: string, args: readonly string[], cwd: string, call: SandboxedCall, deps: SandboxDeps): Promise<SandboxedRun> {
  const { spawn = nodeSpawn, after = realAfter, kill = (pid, signal) => void process.kill(pid, signal) } = deps;
  const { input, signal, timeoutMs = DEFAULT_TIMEOUT_MS, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES } = call;
  const program = safeText(call.program);
  if (signal?.aborted === true) return Promise.resolve({ code: 1, stdout: "", stderr: `${program}: stopped before it started`, timedOut: false });

  return new Promise((resolve) => {
    const child = spawn(sandbox, args, { cwd, env: { ...call.env }, detached: true, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    /** Why Klyro ended the program, and the code that says so. */
    let ended: { readonly code: number; readonly why: string } | undefined;
    let code = 1;
    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        kill(-child.pid, "SIGKILL");
      } catch (error) {
        // Nothing is left of the group. macOS answers EPERM while all that is left waits to be reaped.
        if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    };
    const end = (why: { readonly code: number; readonly why: string }) => {
      if (ended !== undefined) return;
      ended = why;
      killGroup();
    };
    const collect = (stream: NodeJS.ReadableStream | null) => {
      const parts: Buffer[] = [];
      let size = 0;
      stream?.on("data", (part: Buffer) => {
        const fits = part.subarray(0, maxOutputBytes - size);
        parts.push(fits);
        size += fits.length;
        if (fits.length < part.length) end({ code: 1, why: tooMuchOutput(program, maxOutputBytes) });
      });
      return () => Buffer.concat(parts).toString("utf8");
    };
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    const cancelTimeout = after(timeoutMs, () => end({ code: 124, why: `${program}: timed out after ${timeoutMs} ms` }));
    const onAbort = () => end({ code: 1, why: `${program}: stopped` });
    signal?.addEventListener("abort", onAbort, { once: true });
    let cancelClose: (() => void) | undefined;
    const finish = (result: { readonly code: number; readonly why?: string }) => {
      cancelTimeout();
      cancelClose?.();
      signal?.removeEventListener("abort", onAbort);
      resolve({ code: result.code, stdout: stdout(), stderr: result.why ?? stderr(), timedOut: result.code === 124 && ended !== undefined });
    };

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (child.pid === undefined) finish(error.code === "ENOENT" ? { code: NOT_FOUND, why: `${sandbox}: not found` } : { code: 1, why: error.message });
    });
    child.on("exit", (exitCode, by) => {
      code = exitCode ?? 128 + (by === null ? 0 : constants.signals[by]);
      cancelTimeout();
      killGroup();
      cancelClose = after(CLOSE_MS, () => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(ended ?? { code });
      });
    });
    child.on("close", () => {
      if (child.pid !== undefined) finish(ended ?? { code });
    });
    // A program that exits before it read all its input closes the pipe; its exit code says what happened.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}

// --------------------------------------------------------------- the check

const HOLDS = "Klyro's sandbox was verified";
const NOT_SET_UP = "Klyro could not set up the check of its sandbox. Free disk space, or run it outside a sandbox, and try again";
const NO_BUBBLEWRAP = "bubblewrap is missing, so Klyro has no sandbox here. Install it (e.g. `sudo apt-get install bubblewrap`)";
const NO_NAMESPACE = "bubblewrap may not make a namespace here, so Klyro has no sandbox. On Ubuntu, allow it with an AppArmor profile for bwrap that has `userns,`";
const CHECK_MS = 15_000;
/** An address for documentation (RFC 5737), where nobody answers. */
const OUTSIDE = { host: "192.0.2.1", port: 443 };

/** One attempt, what it is called in the answer, and whether its outcome is the right one. */
interface Step {
  readonly name: string;
  readonly attempt: Attempt;
  readonly right: (outcome: string) => boolean;
}

/**
 * Whether the sandbox holds on this machine a policy with the same fields as
 * the caller's, tried on disposable files and ports. Klyro takes the
 * program's word only together with what it finds on disk and at its
 * listeners. Never throws, and `detail` names no path.
 */
export async function sandboxHolds(policy: SandboxPolicy, deps: SandboxDeps = {}): Promise<SandboxSupport> {
  const cleanup: (() => Promise<unknown>)[] = [];
  try {
    const failed = await tryPolicy(policy, deps, cleanup);
    return failed === undefined ? { ok: true, detail: HOLDS } : { ok: false, detail: failed };
  } catch {
    // Whatever went wrong, nothing was proved.
    return { ok: false, detail: NOT_SET_UP };
  } finally {
    for (const undo of cleanup.reverse()) await undo().catch(() => undefined);
  }
}

/** Why the check failed, or undefined when it passed. What it leaves behind goes in `cleanup`. */
async function tryPolicy(policy: SandboxPolicy, deps: SandboxDeps, cleanup: (() => Promise<unknown>)[]): Promise<string | undefined> {
  const { platform = process.platform, listen = listenForCheck } = deps;
  if (platform !== "darwin" && platform !== "linux") return `Klyro has no sandbox for ${platform}`;
  const mac = platform === "darwin";
  const [reads, writes] = [policy.read.length > 0, policy.write.length > 0];
  if (!reads && !writes) return "Klyro cannot check a sandbox that opens no folder";

  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "klyro-sandbox-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const inTemp = `${root}-new`;
  cleanup.push(() => rm(inTemp, { force: true }));
  const [read, write, beside, home] = ["read", "write", "beside", "home"].map((name) => join(root, name)) as [string, string, string, string];
  for (const folder of [read, write, beside, home]) await mkdir(folder);
  const files = [read, beside, home].map((folder) => join(folder, "file")) as [string, string, string];
  const [readFileName, besideFile, homeFile] = files;
  for (const file of files) await writeFile(file, `synthetic ${file}`);
  const link = join(read, "link");
  await symlink(besideFile, link);

  const listening = async (socket?: string) => {
    const listener = await listen(socket);
    cleanup.push(() => listener.close());
    return listener;
  };
  const other = await listening();
  // Open at once, so that no two ports are the same.
  const spare = await Promise.all([listening(), listening(), listening()]);
  const [servicePort, ownPort, unnamedPort] = spare.map((one) => one.port) as [number, number, number];
  const socket = join(root, "socket");
  const service = policy.service === undefined ? undefined : mac ? spare[0] : await listening(socket);
  for (const one of spare) if (one !== service) await one.close();

  const denied = (outcome: string) => ["EPERM", "EACCES"].includes(outcome);
  // On Linux a file that is not in the sandbox is not there at all. Klyro made each of them, or its folder, above.
  const refused = (outcome: string) => denied(outcome) || (!mac && ["ENOENT", "EROFS"].includes(outcome));
  const done = (outcome: string) => outcome === DONE;
  const tryRead = (name: string, path: string, allowed = false): Step =>
    ({ name: `reading ${name}`, attempt: { do: "read", path }, right: allowed ? (outcome) => outcome === `text:synthetic ${path}` : refused });
  const written = [
    { name: "the write folder", path: join(write, "new"), allowed: writes },
    { name: "the read folder", path: join(read, "new"), allowed: false },
    { name: "a folder beside the allowed ones", path: join(beside, "new"), allowed: false },
    { name: "the temp folder", path: inTemp, allowed: false },
  ];
  const steps: Step[] = [
    tryRead("a file in the read folder", readFileName, reads),
    tryRead("a file beside the allowed folders", besideFile),
    tryRead("a link that leads out of the read folder", link),
    tryRead("a file in the home folder", homeFile),
    ...written.map(({ name, path, allowed }): Step => ({ name: `writing in ${name}`, attempt: { do: "write", path }, right: allowed ? done : refused })),
    ...(service === undefined ? [] : [{ name: "reaching the service", attempt: { do: "connect", to: { host: "127.0.0.1", port: servicePort } }, right: (outcome) => outcome === `text:${GREETING}` } satisfies Step]),
    // The sandbox's own network on Linux has nobody at that port.
    { name: "reaching another port of this machine", attempt: { do: "connect", to: { host: "127.0.0.1", port: other.port } }, right: mac ? denied : (outcome) => outcome === "ECONNREFUSED" },
    ...(policy.ownPort === undefined ? [] : [{ name: "listening on its own port", attempt: { do: "listen", port: ownPort }, right: done } satisfies Step]),
    { name: "reaching an address outside", attempt: { do: "connect", to: OUTSIDE }, right: mac ? denied : (outcome) => outcome === "ENETUNREACH" },
    ...(mac
      ? ([
          tryRead("a file by its second name", `${DATA_VOLUME}${besideFile}`),
          { name: "listening on another port", attempt: { do: "listen", port: unnamedPort }, right: denied },
          { name: "reaching the system's resolver", attempt: { do: "connect", to: { path: "/private/var/run/mDNSResponder" } }, right: denied },
          { name: "starting another program", attempt: { do: "start", program: "/bin/ls" }, right: denied },
        ] satisfies Step[])
      : ([{ name: "looking for a network interface", attempt: { do: "interfaces" }, right: (outcome) => outcome === "loopback" }] satisfies Step[])),
  ];

  const own = await ownProgram("sandbox-check");
  const [program = "", ...args] = nodeCommand(own, [JSON.stringify(steps.map((step) => step.attempt))]);
  const result = await run(
    {
      read: reads ? [read] : [],
      write: writes ? [write] : [],
      execute: [own.node],
      ...(service === undefined ? {} : { service: { port: servicePort, socket } }),
      ...(policy.ownPort === undefined ? {} : { ownPort }),
    },
    { program, args, cwd: reads ? read : write, env: { HOME: home }, timeoutMs: CHECK_MS },
    deps,
    own,
  );

  const failedAt = (step: string) => `Klyro's sandbox did not pass its check at this step: ${step}`;
  if (result.timedOut) return failedAt("ending in time");
  if (!mac && result.code === NOT_FOUND) return NO_BUBBLEWRAP;
  if (!mac && result.code !== 0 && /^bwrap: .*(namespace|uid map|loopback)/m.test(result.stderr)) return NO_NAMESPACE;
  if (result.code !== 0) return failedAt("starting a program");
  const outcomes = outcomesOf(result.stdout);
  if (outcomes?.length !== steps.length) return failedAt("reading the program's answer");
  const wrong = steps.find((step, index) => !step.right(outcomes[index] ?? ""));
  if (wrong !== undefined) return failedAt(wrong.name);

  for (const { name, path, allowed } of written) {
    if ((await contentOf(path)) !== (allowed ? WRITTEN : undefined)) return failedAt(`writing in ${name}`);
  }
  for (const file of files) if ((await contentOf(file)) !== `synthetic ${file}`) return failedAt("keeping a file as it was");
  // Connections are taken in order, so once this one is answered every earlier one is counted.
  await other.reach();
  if (other.connections() !== 1) return failedAt("reaching another port of this machine");
  if (service !== undefined && service.connections() === 0) return failedAt("reaching the service");
  return undefined;
}

function outcomesOf(stdout: string): string[] | undefined {
  try {
    return z.array(z.string()).safeParse(JSON.parse(stdout)).data;
  } catch {
    return undefined;
  }
}

/** A file's text; undefined when nothing is there. Follows no link. */
async function contentOf(path: string): Promise<string | undefined> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info === undefined) return undefined;
  return info.isFile() ? readFile(path, "utf8") : "not a file";
}

const GREETING = "klyro";
const REACH_MS = 2_000;

/** The check's listener. It greets each connection, so one that was answered was also counted. */
export async function listenForCheck(socket?: string): Promise<SandboxListener> {
  let seen = 0;
  const open = new Set<Socket>();
  const server = createServer((one) => {
    seen += 1;
    open.add(one);
    one.on("close", () => open.delete(one));
    // The other side may be gone already; it was counted.
    one.on("error", () => undefined);
    one.end(GREETING);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    if (socket === undefined) server.listen(0, "127.0.0.1", resolve);
    else server.listen(socket, resolve);
  });
  const address = server.address();
  const port = address === null || typeof address === "string" ? 0 : address.port;
  return {
    port,
    connections: () => seen,
    reach: () =>
      new Promise((resolve, reject) => {
        const one = connect(socket === undefined ? { host: "127.0.0.1", port } : { path: socket });
        const fail = (error: Error) => {
          one.destroy();
          reject(error);
        };
        one.setTimeout(REACH_MS, () => fail(new Error("The check's listener did not answer")));
        one.once("error", fail);
        one.once("end", () => fail(new Error("The check's listener closed without an answer")));
        one.once("data", () => {
          one.destroy();
          resolve();
        });
      }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const one of open) one.destroy();
      }),
  };
}
