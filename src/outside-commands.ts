import type { Readable, Writable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { KlyroConfig } from "./config.js";
import { readBudget } from "./github/budget.js";
import { callingSession, type HelperDeps, programFolders, requireDefaultFolders, sessionProgramEnv } from "./helper.js";
import { type BudgetGuardModule, CHECK_FAILED_REASON, guardContext, loadBudgetGuard, shellCallReason } from "./plugin/guard-hook.js";
import { NOT_LISTED_REASON, readListedCommand } from "./plugin/listed-commands.js";
import { bytesAsText, GRACE_MS, programStarter, type StartedProgram, type StartProgram, withoutTerminalSequences } from "./program-starter.js";
import { Refusal } from "./refusal.js";
import { CANARY_PENDING_REASON, heldByCanary } from "./sessions/canary.js";
import { credentialFiles } from "./sessions/credential-files.js";
import type { SessionRecord } from "./sessions/registry.js";
import { EXCLUDED_COMMANDS } from "./sessions/sandbox.js";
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
/** From SIGTERM to SIGKILL when the server ends: Codex kills the server 2 seconds after its SIGTERM. */
const END_GRACE_MS = 1_000;
/** How long the server then waits to see the killed groups gone. */
const END_WAIT_MS = 500;

export const TOO_LONG_REASON = `this call is longer than ${MAX_COMMAND_CHARACTERS} characters. Put the long text in a file in your worktree and pass the file.`;
export const TOO_MANY_REASON = `${MAX_RUNNING} commands are running already; wait until one ends, then try again.`;
const ENDING_REASON = "the server is ending, so nothing was started.";
const CANCELLED_REASON = "the call was cancelled, so nothing was started.";

// ---------------------------------------------------------------- the output

const KEPT_HALF = 128 * 1024;

/** Bytes as text to show. */
const shown = (bytes: Buffer): string => withoutTerminalSequences(bytesAsText(bytes));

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

// ---------------------------------------------------------------- the server

export interface OutsideCommandsDeps extends Pick<HelperDeps, "env" | "home" | "stateDir" | "configDir" | "cwd" | "sessions" | "bin" | "node" | "tempRoots"> {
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

/** Every check of one call, in SPEC's order; what it would start, or a refusal. Starts nothing. */
async function planOf(deps: OutsideCommandsDeps, budget: BudgetGuardModule, command: string): Promise<Plan> {
  requireDefaultFolders(deps, CALLER);
  const { record } = await readable("sessions.json in its state folder", callingSession(deps, CALLER, "use it"));
  if (record.role !== "worker") throw new Refusal(`${CALLER} did not run: only a worker's session uses it`);
  // Asked here too, since this holds also when the hooks do not run.
  if (await heldByCanary(deps.stateDir, record.name)) throw new Refusal(CANARY_PENDING_REASON);

  const reason = await guardReason(deps, budget, record, command);
  if (reason !== undefined) throw new Refusal(reason);

  const [name, ...args] = readListedCommand(command);
  // Every listed command is Klyro's own; one of another program would need its own checks here first.
  if (name !== "klyro") throw new Refusal(NOT_LISTED_REASON);

  const { path } = await programFolders({ ...deps, config: await readable("config.json in its config folder", deps.config()) }, record);
  // An empty PATH means the current folder to some programs, and that is the session's own.
  if (path === "") throw new Refusal("PATH names no folder outside the ones a session can write, so klyro was not started.");
  return { file: deps.node, args: [deps.bin, ...args], cwd: record.cwd, env: programEnv(deps, record, path) };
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

/** A helper's environment, but without its `GIT_DIR`, so a `klyro` command finds the worktree itself; no variable of the GitHub CLI, which `klyro` starts itself, passes, and that CLI asks nothing. */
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
