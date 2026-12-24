import { spawn } from "node:child_process";
import { constants } from "node:os";
import type { Readable, Writable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { type After, realAfter } from "./clock.js";
import { repoAccess } from "./codehost/access.js";
import type { KlyroConfig } from "./config.js";
import type { Runner } from "./exec.js";
import { readBudget } from "./github/budget.js";
import { callingSession, type HelperDeps, programFolders, requireDefaultFolders, sessionProgramEnv } from "./helper.js";
import { type BudgetGuardModule, CHECK_FAILED_REASON, guardContext, loadBudgetGuard, recordGhCalls, shellCallReason } from "./plugin/guard-hook.js";
import { Refusal } from "./refusal.js";
import { safeCommand } from "./runtime-command.js";
import { credentialFiles } from "./sessions/credential-files.js";
import type { SessionRecord } from "./sessions/registry.js";
import { configEnv, guardRepo, SAFE_GIT_CONFIG, safeGitEnv, trustWorktree } from "./sessions/safe-git.js";
import { EXCLUDED_COMMANDS, WORKER_DENY } from "./sessions/sandbox.js";
import { safeText } from "./text.js";

/**
 * `klyro outside-commands` (SPEC "Session sandbox", "Credentials as
 * processes"): an MCP server over stdio that runs the commands of
 * EXCLUDED_COMMANDS for one worker session, for a runtime that cannot run a
 * listed command outside its own sandbox. The command text comes from a model
 * that may follow injected text, so every check runs before anything starts,
 * no shell reads the text, and a check that fails refuses the call.
 */

const CALLER = "klyro outside-commands";
/** The most characters a call's text may hold. */
const MAX_COMMAND_CHARACTERS = 20_000;
const MAX_RUNNING = 8;
/** From SIGTERM to SIGKILL when a call is cancelled or its program leaves something running. */
const GRACE_MS = 5_000;
/** The same when the server ends: Codex kills the server 2 seconds after its SIGTERM. */
const END_GRACE_MS = 1_000;
/** How long the server then waits to see the killed groups gone. */
const END_WAIT_MS = 500;

export const NOT_LISTED_REASON = "this tool runs only the commands its description lists; run this one in the shell.";
export const UNREADABLE_REASON = "this call cannot be read exactly. Write its arguments as plain words, and put any other character in single quotes.";
export const TOO_LONG_REASON = `this call is longer than ${MAX_COMMAND_CHARACTERS} characters. Put the long text in a file in your worktree and pass the file.`;
export const TOO_MANY_REASON = `${MAX_RUNNING} commands are running already; wait until one ends, then try again.`;
const ENDING_REASON = "the server is ending, so nothing was started.";
const CANCELLED_REASON = "the call was cancelled, so nothing was started.";

// ------------------------------------------------------------------ the text

/** One of the lists' patterns: ` *` at the end also matches the bare command, any other `*` any text. */
function patternOf(pattern: string): RegExp {
  const bare = pattern.endsWith(" *") ? pattern.slice(0, -2) : pattern;
  const text = bare.split("*").map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("[\\s\\S]*");
  return new RegExp(`^${text}${bare === pattern ? "" : "(?: [\\s\\S]*)?"}$`);
}

const LISTED = EXCLUDED_COMMANDS.map(patternOf);
const DENIED = WORKER_DENY.map(patternOf);

/** The arguments `sh` would give the program, or undefined for a text with anything but the pieces it knows. */
function cut(text: string): string[] | undefined {
  if (text.includes("\0")) return undefined;
  // A gap, a quoted text, `\'`, plain characters, or the `#` of a reference.
  const next = /([ \t]+)|'([^']*)'|(\\')|([A-Za-z0-9_./:,=@+%-]+|(?<=[A-Za-z0-9_.-])#(?=[0-9]))/y;
  const args: string[] = [];
  let word: string | undefined;
  while (next.lastIndex < text.length) {
    const piece = next.exec(text);
    if (piece === null) return undefined;
    const [, gap, quoted, quote, plain] = piece;
    if (gap === undefined) {
      word = (word ?? "") + (quoted ?? (quote !== undefined ? "'" : (plain ?? "")));
    } else if (word !== undefined) {
      args.push(word);
      word = undefined;
    }
  }
  if (word !== undefined) args.push(word);
  return args;
}

/** The arguments of a call on the list, its program first. Refuses every other text. */
export function readListedCommand(command: string): readonly string[] {
  const text = command.trim().replace(/[ \t]2>&1$/, "").trimEnd();
  // A quoted text and an escaped character stay as they are; only the gaps between words count as one space.
  const spaced = text.replace(/\\[\s\S]|'[^']*'|[ \t]+/g, (part) => (/^[ \t]/.test(part) ? " " : part));
  if (DENIED.some((pattern) => pattern.test(spaced)) || !LISTED.some((pattern) => pattern.test(spaced))) throw new Refusal(NOT_LISTED_REASON);
  const args = cut(text);
  if (args === undefined) throw new Refusal(UNREADABLE_REASON);
  // Once more on what the program gets: a quote inside an option's name hides it from the match above.
  const given = args.join(" ");
  if (DENIED.some((pattern) => pattern.test(given))) throw new Refusal(NOT_LISTED_REASON);
  return args;
}

// ---------------------------------------------------------------- the output

const KEPT_HALF = 128 * 1024;
/** Terminal escape sequences: CSI, the ones that carry a text (ended on its own line at the latest), and the short ones. */
const ESCAPES = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?|\x1b[ -/]*[0-~]?/g;
/** Control characters other than tab and newline. */
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** Bytes as text to show. A byte that is no UTF-8 becomes `?`, so the text is never longer than the bytes. */
function shown(bytes: Buffer): string {
  return bytes.toString("utf8").replaceAll("\ufffd", "?").replace(ESCAPES, "").replace(CONTROLS, "");
}

/** How many bytes at the end of `bytes` begin a UTF-8 character that is cut off there. */
function cutAtEnd(bytes: Buffer): number {
  for (let n = 1; n <= Math.min(3, bytes.length); n += 1) {
    const byte = bytes[bytes.length - n] ?? 0;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > n ? n : 0;
  }
  return 0;
}

/** How many bytes at the start of `bytes` end a UTF-8 character that began before them. */
function cutAtStart(bytes: Buffer): number {
  let n = 0;
  while (n < 3 && ((bytes[n] ?? 0) & 0xc0) === 0x80) n += 1;
  return n;
}

/** A program's output as it comes, holding only the first and the last 128 KiB. */
export class KeptOutput {
  private readonly head = Buffer.alloc(KEPT_HALF);
  /** A ring: the next byte goes to `written % KEPT_HALF`. */
  private readonly tail = Buffer.alloc(KEPT_HALF);
  private headLength = 0;
  /** Bytes that came after the head was full. */
  private written = 0;

  add(chunk: Buffer): void {
    const first = chunk.copy(this.head, this.headLength);
    this.headLength += first;
    const rest = chunk.subarray(first);
    // Only the last of a long chunk can stay; what is skipped still counts.
    const skipped = Math.max(0, rest.length - KEPT_HALF);
    const kept = rest.subarray(skipped);
    const at = (this.written + skipped) % KEPT_HALF;
    const copied = kept.copy(this.tail, at);
    kept.copy(this.tail, 0, copied);
    this.written += rest.length;
  }

  text(): string {
    const head = this.head.subarray(0, this.headLength);
    if (this.written <= KEPT_HALF) return shown(Buffer.concat([head, this.tail.subarray(0, this.written)]));
    const at = this.written % KEPT_HALF;
    const tail = Buffer.concat([this.tail.subarray(at), this.tail.subarray(0, at)]);
    // A character that the cut goes through is left out whole.
    const [end, start] = [cutAtEnd(head), cutAtStart(tail)];
    return `${shown(head.subarray(0, head.length - end))}\n[${this.written - KEPT_HALF + end + start} bytes left out]\n${shown(tail.subarray(start))}`;
  }
}

// --------------------------------------------------------------- the program

export interface StartOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** Gets both output streams as they come. */
  readonly output: (chunk: Buffer) => void;
}

/** A started program and the process group it leads. */
export interface StartedProgram {
  /** The exit code once the program ended and what it had written was read; undefined when it did not start. */
  readonly done: Promise<number | undefined>;
  /** Resolves once nothing of its group is left. */
  readonly gone: Promise<void>;
  /** Ends the group: SIGTERM now, SIGKILL after `graceMs`. A later call can only shorten the wait. */
  end(graceMs: number): void;
}

export type StartProgram = (file: string, args: readonly string[], options: StartOptions) => StartedProgram;

/** How often a group whose program ended is looked at, until it is empty. */
const GROUP_POLL_MS = 50;
/** After the program ended, its output is read until none came for this long, or at most for DRAIN_MAX_MS: a child it left can hold the pipes open. */
const DRAIN_QUIET_MS = 100;
const DRAIN_MAX_MS = 1_000;

/**
 * Starts programs in a process group of their own, with an empty standard
 * input and no time limit. `graceMs` is what a child that a program left
 * behind gets before SIGKILL.
 */
export function programStarter(after: After = realAfter, graceMs = GRACE_MS): StartProgram {
  return (file, args, { cwd, env, output }) => {
    const child = spawn(file, [...args], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const group = child.pid;
    if (group === undefined) {
      return { done: new Promise((resolve) => child.once("error", () => resolve(undefined))), gone: Promise.resolve(), end: () => undefined };
    }
    // Such as a signal that could not be sent: the exit event still tells how the program ended.
    child.on("error", () => undefined);
    let empty = false;
    /** False once the group holds no process that can get a signal. */
    const signal = (name: NodeJS.Signals | 0): boolean => {
      try {
        if (!empty) process.kill(-group, name);
        return !empty;
      } catch {
        return false;
      }
    };
    let ending = false;
    const end = (ms: number): void => {
      if (empty) return;
      if (!ending) signal("SIGTERM");
      ending = true;
      after(ms, () => signal("SIGKILL"));
    };
    let resolveGone = (): void => undefined;
    const gone = new Promise<void>((resolve) => (resolveGone = resolve));
    const watch = (): void => {
      if (signal(0)) {
        after(GROUP_POLL_MS, watch);
        return;
      }
      // Its id may now go to another group, so no signal is sent to it again.
      empty = true;
      resolveGone();
    };
    let came = false;
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("error", () => undefined);
      stream.on("data", (chunk: Buffer) => {
        came = true;
        output(chunk);
      });
    }
    const done = new Promise<number>((resolve) => {
      child.once("exit", (code, name) => {
        end(graceMs);
        watch();
        const finish = (): void => {
          child.stdout.destroy();
          child.stderr.destroy();
          resolve(code ?? 128 + (name !== null ? constants.signals[name] : 0));
        };
        child.once("close", finish);
        const quiet = (): void => {
          came = false;
          after(DRAIN_QUIET_MS, () => {
            // Timers come before the pipes in a turn of the event loop, so on a busy machine the pipes get one more turn.
            setImmediate(() => (came ? quiet() : finish()));
          });
        };
        quiet();
        after(DRAIN_MAX_MS, finish);
      });
    });
    return { done, gone, end };
  };
}

// ---------------------------------------------------------------- the server

export interface OutsideCommandsDeps extends Pick<HelperDeps, "env" | "home" | "stateDir" | "configDir" | "cwd" | "sessions" | "bin" | "node" | "tempRoots"> {
  /** Runs the worktree check's git; it only reads config files. */
  readonly run: Runner;
  readonly config: () => Promise<KlyroConfig>;
  readonly now: () => number;
  /** Defaults to `programStarter()`. */
  readonly start?: StartProgram;
  /** Defaults to `shellCallReason`; only tests set it. */
  readonly guard?: typeof shellCallReason;
}

export interface OutsideCommands {
  readonly server: McpServer;
  /** Starts nothing more, ends every running group, and resolves once they are gone or got SIGKILL. */
  end(): Promise<void>;
}

/** What a call starts, once every check passed. */
interface Plan {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

/** Loads what the budget step otherwise loads on its first use, so a later `klyro update` cannot break a call half way. */
async function loadedBudget(deps: OutsideCommandsDeps): Promise<BudgetGuardModule> {
  await readBudget(deps.stateDir, deps.now());
  return loadBudgetGuard();
}

const DESCRIPTION = [
  "Runs one command outside your sandbox, with the owner's own sign-in, in your worktree, and gives back its output and exit code.",
  `It takes only these commands: ${EXCLUDED_COMMANDS.map((pattern) => `\`${pattern}\``).join(", ")}. Run everything else in the shell.`,
  "Write the call as in a shell, on its own: no pipe, redirect, variable or second command. Keep the command's words plain and put any other text in single quotes.",
].join("\n");

/** The server for the session its environment names. Resolves once all code a call needs is loaded. */
export async function createOutsideCommands(deps: OutsideCommandsDeps): Promise<OutsideCommands> {
  const start = deps.start ?? programStarter();
  const budget = await loadedBudget(deps);
  const groups = new Set<StartedProgram>();
  let calls = 0;
  let ending = false;

  const run = async (command: string, signal: AbortSignal): Promise<{ text: string; failed: boolean }> => {
    if (command.length > MAX_COMMAND_CHARACTERS) throw new Refusal(TOO_LONG_REASON);
    if (calls >= MAX_RUNNING) throw new Refusal(TOO_MANY_REASON);
    calls += 1;
    try {
      const plan = await planOf(deps, budget, command);
      // Nothing is awaited from here to the start, so a cancelled call or an ending server starts nothing.
      if (ending) throw new Refusal(ENDING_REASON);
      if (signal.aborted) throw new Refusal(CANCELLED_REASON);
      recordGhCalls(command, { KLYRO_SESSION: deps.env.KLYRO_SESSION }, deps.stateDir, deps.now);
      const kept = new KeptOutput();
      const program = start(plan.file, plan.args, { cwd: plan.cwd, env: plan.env, output: (chunk) => kept.add(chunk) });
      groups.add(program);
      void program.gone.then(() => groups.delete(program));
      const cancel = (): void => program.end(GRACE_MS);
      signal.addEventListener("abort", cancel, { once: true });
      const code = await program.done;
      signal.removeEventListener("abort", cancel);
      if (code === undefined) throw new Refusal("the program could not be started.");
      const text = kept.text();
      return { text: `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}exit code ${code}`, failed: code !== 0 };
    } finally {
      calls -= 1;
    }
  };

  const server = new McpServer({ name: "klyro-outside-commands", version: "1" });
  server.registerTool(
    "run",
    {
      description: DESCRIPTION,
      inputSchema: z.object({ command: z.string().describe(`The call as typed in a shell, at most ${MAX_COMMAND_CHARACTERS} characters`) }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ command }, { signal }) => {
      const { text, failed } = await run(command, signal).catch((error: unknown) => ({
        // Only a refusal's own text goes out: another error's message can quote the call or a file.
        text: `Klyro: ${error instanceof Refusal ? safeText(error.message) : CHECK_FAILED_REASON}`,
        failed: true,
      }));
      return { content: [{ type: "text", text }], ...(failed ? { isError: true } : {}) };
    },
  );

  return {
    server,
    end: async () => {
      ending = true;
      const running = [...groups];
      for (const program of running) program.end(END_GRACE_MS);
      // This timer also keeps the process alive until the groups got their SIGKILL.
      let timer: NodeJS.Timeout | undefined;
      const waited = new Promise<void>((resolve) => (timer = setTimeout(resolve, END_GRACE_MS + END_WAIT_MS)));
      await Promise.race([Promise.all(running.map((program) => program.gone)), waited]);
      clearTimeout(timer);
    },
  };
}

/** Every check of one call, in SPEC's order; what it would start, or a refusal. Starts nothing but the worktree check's git. */
async function planOf(deps: OutsideCommandsDeps, budget: BudgetGuardModule, command: string): Promise<Plan> {
  requireDefaultFolders(deps, CALLER);
  const { record } = await readable("sessions.json in its state folder", callingSession(deps, CALLER, "use it"));
  if (record.role !== "worker") throw new Refusal(`${CALLER} did not run: only a worker's session uses it`);

  const reason = await guardReason(deps, budget, record, command);
  if (reason !== undefined) throw new Refusal(reason);

  const [name = "", ...args] = readListedCommand(command);

  const { roots, path } = await programFolders({ ...deps, config: await readable("config.json in its config folder", deps.config()) }, record);
  const cwd = record.cwd;
  const env = programEnv(deps, record, path);
  if (name === "klyro") {
    // An empty PATH means the current folder to some programs, and that is the session's own.
    if (path === "") throw new Refusal("PATH names no folder outside the ones a session can write, so klyro was not started.");
    return { file: deps.node, args: [deps.bin, ...args], cwd, env };
  }
  const { program } = repoAccess.github.cli;
  if (name !== program) throw new Refusal(NOT_LISTED_REASON);
  // Both are only looked up here, since the worktree check needs a `git` that the session cannot have planted.
  const [file, git] = await Promise.all([program, "git"].map(async (wanted) => {
    const found = await safeCommand(wanted, path, roots, wanted);
    return "file" in found ? found.file : undefined;
  }));
  const admin = git === undefined ? undefined : await requireOwnWorktree(deps, record, git, env);
  if (file === undefined || admin === undefined) throw new Refusal(`${file === undefined ? program : "git"} was not found on PATH outside the folders a session can write, so ${program} was not started.`);
  // The worktree's `.git` file, which the worker can rewrite, was only compared: git gets the folder that was checked and never follows it.
  // The config wins over the clone's, so an fsmonitor or a hooks folder written there after the check does not run.
  // Without an index, `git status` fails before it enters a folder of the worktree, and the CLI goes on without it.
  return { file, args, cwd, env: { ...env, ...configEnv(SAFE_GIT_CONFIG), GIT_DIR: admin, GIT_WORK_TREE: cwd, GIT_INDEX_FILE: "/dev/null" } };
}

/** The same promise, but an error that is no refusal becomes one that says what to fix, without the error's own text, which can quote the file. */
async function readable<T>(what: string, reading: Promise<T>): Promise<T> {
  return reading.catch((error: unknown) => {
    throw error instanceof Refusal ? error : new Refusal(`${what} cannot be read, so nothing was started. Tell your manager: the owner has to repair that file.`);
  });
}

/** What the guard says of the call, asked as the hook asks it, for the session of the record. Any error refuses the call. */
async function guardReason(deps: OutsideCommandsDeps, budget: BudgetGuardModule, record: SessionRecord, command: string): Promise<string | undefined> {
  const { stateDir, configDir, now } = deps;
  const session = { HOME: deps.home, KLYRO_SESSION: record.name, KLYRO_ROLE: record.role, KLYRO_ROOT: record.cwd };
  try {
    const context = guardContext(session, record.cwd, stateDir, configDir, credentialFiles(stateDir));
    return await (deps.guard ?? shellCallReason)(command, session, context, { stateDir, configDir, now, loadBudget: async () => budget });
  } catch {
    return CHECK_FAILED_REASON;
  }
}

/** Refuses unless the session's folder is its worktree of Klyro's clone, with a git config that names no program. Returns the worktree's git folder in the clone. */
async function requireOwnWorktree(deps: OutsideCommandsDeps, record: SessionRecord, git: string, env: Readonly<Record<string, string>>): Promise<string> {
  const refuse = (problem: string) => new Refusal(`the worktree cannot be trusted, so nothing was started: ${problem}`);
  if (record.worktree === undefined) throw refuse("the session's record names none");
  const { repoDir } = record.worktree;
  const run: Runner = (_git, args, options) => deps.run(git, args, { ...options, env: safeGitEnv(env) });
  const trusted = await trustWorktree(run, repoDir, record.cwd);
  if (typeof trusted === "string") throw refuse(trusted);
  const guarded = await guardRepo(run, repoDir, trusted.admin);
  if ("problem" in guarded) throw refuse(guarded.problem);
  return trusted.admin;
}

/** A helper's environment, but without its `GIT_DIR`, so a `klyro` command finds the worktree itself; no variable of the GitHub CLI passes, and the CLI asks nothing. */
function programEnv(deps: OutsideCommandsDeps, record: SessionRecord, path: string): Record<string, string> {
  const own = Object.entries(sessionProgramEnv(deps, record, path)).filter(([name]) => !name.startsWith("GH_") && !name.startsWith("GITHUB_"));
  return { ...Object.fromEntries(own), GH_PROMPT_DISABLED: "1" };
}

// ---------------------------------------------------------------- its life

/** Where the server speaks, and the signals that end it. */
export interface OutsideStdio {
  readonly input: Readable;
  readonly output: Writable;
  /** Calls `handler` on SIGTERM, SIGHUP and SIGINT, for as long as the process lives. */
  readonly onSignal: (handler: () => void) => void;
}

/**
 * Serves the session until its input closes, its output fails or a signal
 * comes, whichever is first, then ends every running program and resolves.
 * It writes only protocol messages to `output`.
 */
export async function serveOutsideCommands(deps: OutsideCommandsDeps, { input, output, onSignal }: OutsideStdio): Promise<void> {
  let stop = (): void => undefined;
  const stopped = new Promise<void>((resolve) => (stop = resolve));
  onSignal(stop);
  for (const event of ["end", "close", "error"]) input.on(event, stop);
  output.on("error", stop);
  const commands = await createOutsideCommands(deps);
  // The transport also closes by itself, on a message too long to read.
  commands.server.server.onclose = stop;
  await commands.server.connect(new StdioServerTransport(input, output));
  await stopped;
  await commands.end();
  await commands.server.close();
}
