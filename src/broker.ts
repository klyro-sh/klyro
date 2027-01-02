import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { type After, type Clock, realAfter } from "./clock.js";
import type { KlyroConfig } from "./config.js";
import { type AuditOutcome, SecretAudit } from "./egress/audit.js";
import { type EgressFileRead, readEgressFile } from "./egress/session-file.js";
import { placeProblem, refusedProgram } from "./environments/model.js";
import type { EnvironmentCommand, EnvironmentStore } from "./environments/store.js";
import { parseRepoName } from "./github/refs.js";
import { type HelperDeps, programFolders, requireDefaultFolders } from "./helper.js";
import { LockTimeoutError, withLock } from "./lock.js";
import { bytesAsText, GRACE_MS, programStarter, type StartedProgram, type StartProgram, withoutTerminalSequences } from "./program-starter.js";
import { Refusal } from "./refusal.js";
import { formatTicketRef, parseTicketRef, ticketRepo, type TicketRef } from "./refs.js";
import { placeInRoots, PROGRAM_FOLDERS, safeCommand, safePath } from "./runtime-command.js";
import { StoredValues } from "./secret-store/forms.js";
import { SECRET_NAME, type SecretStore } from "./secret-store/store.js";
import { sessionDir } from "./sessions/activity.js";
import { workerOnRecord, type WorkerSelf, workerSelf } from "./sessions/worker-self.js";

/**
 * `klyro worker run` (SPEC "Broker commands"): runs one broker command of the
 * worker's environment outside its sandbox, with stored secrets in the
 * program's environment. The name and the arguments come from a model that may
 * follow injected text, so every check runs before anything starts and before
 * the secret store is opened. No text here repeats an argument, or a name that
 * is not of a name's form, and none holds a value.
 */

const CALLER = "klyro worker run";
const STORE_LIMIT_MS = 30_000;
/** The longest a program may run. The worker's playbook names it. */
export const RUN_LIMIT_MS = 5 * 60_000;
/** Both streams together. */
const MAX_OUTPUT_BYTES = 1024 * 1024;
/** From SIGTERM to SIGKILL when `klyro` itself is told to end. */
const STOPPED_GRACE_MS = 1_000;
/** How long the end of a run waits, after the last SIGKILL can have been sent, to see the group gone. */
const GONE_WAIT_MS = 1_000;
/**
 * Where a program finds the programs it starts by their bare name: Klyro's own
 * list, in this order, and nothing of the caller's `PATH`. A worker that chose
 * the folders or their order could choose what runs with the secret.
 */
const PROGRAM_PATH = PROGRAM_FOLDERS.join(delimiter);
const RUN_FOLDER = ".broker-run-";
const LEFT_FOLDER_MS = 60 * 60_000;
/** The shortest password of a URL that is looked for by itself: a shorter one would garble ordinary text. */
const SHORTEST_PASSWORD = 8;

const ASK = `ask your manager with \`klyro worker ask\``;

/** What it takes to say which broker commands a session has. The secret store is not among it. */
export interface BrokerLookupDeps extends Pick<HelperDeps, "env" | "home" | "stateDir" | "configDir"> {
  readonly environments: Pick<EnvironmentStore, "forTicket">;
}

export interface BrokerDeps extends BrokerLookupDeps, Pick<HelperDeps, "tempRoots"> {
  readonly cwd: () => string;
  readonly config: () => Promise<KlyroConfig>;
  readonly store: Pick<SecretStore, "readAll">;
  readonly clock: Clock;
  readonly platform: NodeJS.Platform;
  /** Calls `handler` on SIGTERM, SIGINT and SIGHUP until the function it returns is called. */
  readonly onSignal: (handler: () => void) => () => void;
  /** Runs the limits of the store's read and of the program; `realAfter`, unless a test passes its own. */
  readonly after?: After;
  /** How long a run waits for the last of the program's group; `GRACE_MS + GONE_WAIT_MS`, unless a test passes its own. */
  readonly goneWaitMs?: number;
  /** Defaults to `programStarter()`. */
  readonly start?: StartProgram;
}

/** The parts of a run that a test may replace. Not among them: whose files are read, and where they are. */
export type BrokerParts = Partial<Pick<BrokerDeps, "platform" | "onSignal" | "after" | "goneWaitMs" | "start" | "tempRoots">>;

/** What the worker sees of a run. */
export interface BrokerResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** The file a path leads to: its real path, and what differs when it is replaced or written to. */
interface ProgramFile {
  readonly real: string;
  readonly mark: string;
}

/** What a run starts, once every check passed. */
interface Plan {
  readonly session: string;
  /** The session's ticket, as Klyro writes it. */
  readonly ticket: string;
  /** The command's name. */
  readonly command: string;
  /** As the owner signed it, and as it is started: some programs, such as Debian's `psql`, choose what to do from the name of a link to them. */
  readonly program: string;
  /** What `fileAt` gave for it when the checks looked at it. */
  readonly file: ProgramFile;
  readonly args: readonly string[];
  readonly path: string;
  readonly variables: EnvironmentCommand["variables"];
}

/** A signal to this process: whether one came, and a promise that rejects when one does. */
interface Stop {
  readonly came: () => boolean;
  readonly promise: Promise<never>;
  /** Called at once when it came already. */
  readonly whenStopped: (handler: () => void) => void;
}

/** Runs the broker command `name` with what the worker gives for its places. Throws a refusal, and shows nothing of the output, when it did not run to its own end. */
export async function runBrokerCommand(deps: BrokerDeps, name: string, given: readonly string[]): Promise<BrokerResult> {
  const { stop, release } = listen(deps);
  try {
    const plan = await planOf(deps, name, given);
    return await alone(deps, plan.session, async () => {
      const values = await readValues(deps, stop);
      return withFolder(deps, async (folder) => {
        const env = programEnv(deps, plan, values, folder);
        const over = await recorded(deps, plan, stop, () => runProgram(deps, plan, { values, folder, env }, stop));
        if (over.refusal !== undefined) throw over.refusal;
        return { code: over.outcome, ...cleaned(over.printed, values) };
      });
    });
  } catch (error) {
    // The error of a system call is dropped: its text names a path.
    if (error instanceof Error && "syscall" in error) throw new Refusal(`Klyro cannot use a file that it needs for a broker command, so there is no output to show; ${ASK}`);
    throw error;
  } finally {
    release();
  }
}

const stopped = (): Refusal => new Refusal("this command was stopped, so nothing of the output is shown");

function listen(deps: BrokerDeps): { readonly stop: Stop; readonly release: () => void } {
  const handlers: (() => void)[] = [];
  let came = false;
  const promise = new Promise<never>((_, reject) => handlers.push(() => reject(stopped())));
  // Nobody may be waiting when it rejects.
  promise.catch(() => undefined);
  const release = deps.onSignal(() => {
    came = true;
    for (const handler of handlers) handler();
  });
  return { stop: { came: () => came, promise, whenStopped: (handler) => (came ? handler() : void handlers.push(handler)) }, release };
}

// ---------------------------------------------------------------- the checks

/** Every check of one call, in SPEC's order; what it would start, or a refusal. Starts nothing and does not open the secret store. */
async function planOf(deps: BrokerDeps, name: string, given: readonly string[]): Promise<Plan> {
  requireDefaultFolders(deps, CALLER);
  const self = await workerSelf({ env: deps.env, stateDir: deps.stateDir, cwd: deps.cwd() }, CALLER);
  const command = commandOf(await environmentOf(deps, self), name);
  const args = argumentsOf(command, given);
  // Only the roots: its `path` is the caller's.
  const { roots } = await programFolders({ ...deps, config: await deps.config() }, { cwd: self.worktree.path });
  const file = await checkProgram(command, roots);
  const path = await safePath(PROGRAM_PATH, roots);
  // An empty PATH means the current folder to some programs.
  if (path === "") throw new Refusal(`a session can write every folder of the PATH that Klyro gives a broker command, so nothing was started; ${ASK}`);
  await checkFiles(command, args, roots);
  return { session: self.session, ticket: formatTicketRef(self.ref), command: command.command, program: command.program, file, args, path, variables: command.variables };
}

type Environment = Extract<Awaited<ReturnType<EnvironmentStore["forTicket"]>>, { kind: "environment" }>;

/** What the lookup needs of a session: what its record says. */
type Caller = Pick<WorkerSelf, "session" | "ref" | "track">;

/** The session has no broker commands; `why` is what a run is refused with. */
interface NoCommands {
  readonly kind: "none";
  readonly why: string;
}

/**
 * The environment whose broker commands the session may use now: only behind
 * Klyro's proxy, and only the one it started with, when it started with one.
 * `none` means that the session has no broker commands. What is thrown is an
 * error, which must not pass for that. `file` is the session's egress file.
 */
async function lookUp(deps: BrokerLookupDeps, self: Caller, file: EgressFileRead): Promise<Environment | NoCommands> {
  if (file.kind === "bad") throw new Refusal(`this session's egress file is bad (${file.reason}), so it can run no broker command; ${ASK}`);
  if (file.kind === "missing") return { kind: "none", why: `this session's network does not go through Klyro's proxy, so it can run no broker command; ${ASK}` };
  const none: NoCommands = { kind: "none", why: `this session has no environment, so it has no broker command; ${ASK}` };
  if (self.track === undefined) return none;
  const track = trackOf(self.track);
  const found = await deps.environments.forTicket(track, parseRepoName(ticketRepo(self.ref)));
  if (found.kind === "none") return none;
  if (found.kind === "refused") return { kind: "none", why: `this session can run no broker command: ${found.why}; ${ASK}` };
  if (file.secrets !== undefined && file.secrets.environment !== found.name) {
    return { kind: "none", why: `this session started with another environment than its track or repo has now, so it can run no broker command until it starts again; ${ASK}` };
  }
  return found;
}

/** The same for a run, which every reason refuses. */
async function environmentOf(deps: BrokerLookupDeps, self: Caller): Promise<Environment> {
  const found = await lookUp(deps, self, await readEgressFile(deps.stateDir, self.session));
  if (found.kind === "none") throw new Refusal(found.why);
  return found;
}

/** The broker commands of a session: those a run takes, and the names of those it refuses because their entries do not count. */
export type SessionCommands = Pick<Environment, "commands" | "refusedCommands">;

/**
 * The broker commands that `klyro worker run` would find for this session, by
 * the same lookup. None where a run refuses for the folders, before anything
 * is read, or because the session has no environment. Throws for a bad egress
 * file, a track that cannot be read and environments that cannot be read.
 * `file` is the session's egress file when the caller has read it already.
 */
export async function sessionCommands(deps: BrokerLookupDeps, self: Caller, file?: EgressFileRead): Promise<SessionCommands> {
  const none: SessionCommands = { commands: [], refusedCommands: [] };
  try {
    requireDefaultFolders(deps, CALLER);
  } catch (error) {
    if (error instanceof Refusal) return none;
    throw error;
  }
  const found = await lookUp(deps, self, file ?? (await readEgressFile(deps.stateDir, self.session)));
  return found.kind === "none" ? none : found;
}

/**
 * Whether the worker session in `env` has a broker command that counts, for
 * the line of its start text. The session's folder is not checked: nothing is
 * shown or run for it. Never throws, and drops the error, whose text could
 * hold anything: a worker must not start without its rules because of this.
 */
export async function hasBrokerCommand(deps: BrokerLookupDeps): Promise<boolean> {
  try {
    const self = await workerOnRecord({ env: deps.env, stateDir: deps.stateDir }, CALLER);
    return (await sessionCommands(deps, self)).commands.length > 0;
  } catch {
    return false;
  }
}

/** The track as the session's record has it. */
function trackOf(text: string): TicketRef {
  try {
    return parseTicketRef(text);
  } catch {
    throw new Refusal(`the track on this session's record cannot be read, so it can run no broker command; ${ASK}`);
  }
}

function commandOf(environment: Environment, name: string): EnvironmentCommand {
  const command = environment.commands.find((one) => one.command === name);
  if (command !== undefined) return command;
  const refused = environment.refusedCommands.find((one) => one.command === name);
  if (refused !== undefined && SECRET_NAME.test(name)) throw new Refusal(`the broker command ${name} is not usable now: ${refused.why}; ${ASK}`);
  throw new Refusal(`this session's environment has no broker command of that name; ${ASK}`);
}

/** The arguments the program gets: each fixed one as signed, and each place as its signed prefix with the worker's text right after it. */
function argumentsOf({ command, args }: EnvironmentCommand, given: readonly string[]): string[] {
  const places = args.filter((arg) => typeof arg !== "string").length;
  if (given.length !== places) throw new Refusal(`${command} takes ${places} ${places === 1 ? "argument" : "arguments"}, and ${given.length} were given; nothing was started`);
  const texts = given.values();
  let at = 0;
  return args.map((arg) => {
    if (typeof arg === "string") return arg;
    at += 1;
    const text = texts.next().value ?? "";
    const problem = placeProblem(arg.kind, text);
    if (problem !== undefined) throw new Refusal(`argument ${at} of ${command} does not fit: ${problem}; nothing was started`);
    return `${arg.prefix}${text}`;
  });
}

/** The file that `path` leads to now; undefined when there is none. */
async function fileAt(path: string): Promise<ProgramFile | undefined> {
  try {
    const real = await realpath(path);
    const { dev, ino, ctimeNs } = await stat(real, { bigint: true });
    return { real, mark: [dev, ino, ctimeNs].join(" ") };
  } catch {
    return undefined;
  }
}

/** Looks at the program as a file, and gives that file. At signing only its name was looked at. */
async function checkProgram({ command, program }: EnvironmentCommand, roots: readonly string[]): Promise<ProgramFile> {
  const found = await safeCommand(program, "", roots, "");
  // Klyro's own text: safeCommand's names a runtime's setting.
  const file = "file" in found ? await fileAt(found.file) : undefined;
  if (file === undefined || (await placeInRoots(file.real, roots)) !== undefined) throw new Refusal(`the program of ${command} is not an executable file, or it is where a session can write, so it was not started; ${ASK}`);
  if (refusedProgram(basename(file.real))) {
    throw new Refusal(`the program of ${command} is a link to a shell, an interpreter or another program that is never a broker command, so it was not started; ${ASK}`);
  }
  return file;
}

/** Refuses when an argument names a file where a session can write: a worker could have written it after the owner signed its path. */
async function checkFiles({ command, args: signed }: EnvironmentCommand, args: readonly string[], roots: readonly string[]): Promise<void> {
  for (const [i, arg] of args.entries()) {
    const own = signed[i];
    const texts = [arg, ...(own !== undefined && typeof own !== "string" ? [own.prefix] : [])];
    // The text itself, and what stands after its first `=`, as in `--file=/a/b`.
    for (const path of texts.flatMap((text) => [text, text.slice(text.indexOf("=") + 1)]).filter(isAbsolute)) {
      if ((await placeInRoots(path, roots)) !== undefined) {
        throw new Refusal(`argument ${i + 1} of the program of ${command} names a path where a session can write, so it was not started; ${ASK}`);
      }
    }
  }
}

// ------------------------------------------------------ the lock and the values

/** Runs `work` while no other run of the session lasts; refuses at once when one does. */
async function alone<T>({ stateDir, clock }: BrokerDeps, session: string, work: () => Promise<T>): Promise<T> {
  let mine = false;
  try {
    return await withLock(join(sessionDir(stateDir, session), "broker.lock"), { clock, waitMs: 0 }, () => {
      mine = true;
      return work();
    });
  } catch (error) {
    if (!mine && error instanceof LockTimeoutError) throw new Refusal("this session runs a broker command already; wait until it ends, then try again");
    throw error;
  }
}

/** Every stored value, from one read. */
async function readValues({ store, after = realAfter }: BrokerDeps, stop: Stop): Promise<ReadonlyMap<string, string>> {
  let cancel = (): void => undefined;
  const late = new Promise<never>((_, reject) => {
    cancel = after(STORE_LIMIT_MS, () => reject(new Error("too late")));
  });
  try {
    return await Promise.race([store.readAll(), late, stop.promise]);
  } catch {
    if (stop.came()) throw stopped();
    // The first error is dropped, not kept as the cause: its text could hold anything.
    throw new Refusal(`Klyro cannot read its secret store, so nothing was started; ${ASK}`);
  } finally {
    cancel();
  }
}

// ------------------------------------------------------------------- the run

/**
 * Runs `work` with a new, empty folder in Klyro's config folder, which the
 * sandbox closes: a history or cache file the program writes there never
 * reaches the worker.
 */
async function withFolder<T>(deps: BrokerDeps, work: (folder: string) => Promise<T>): Promise<T> {
  const folder = await newFolder(deps).catch(() => {
    // The error is dropped: its text names a path.
    throw new Refusal(`Klyro cannot make the folder that the program runs in, so nothing was started; ${ASK}`);
  });
  try {
    return await work(folder);
  } finally {
    await removeFolder(folder);
  }
}

/** One that cannot be removed is tried again by a run an hour later. */
const removeFolder = (folder: string) => rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);

/** A new folder for a run, after the removal of those that earlier runs left. */
async function newFolder({ configDir, clock }: BrokerDeps): Promise<string> {
  for (const name of await readdir(configDir)) {
    if (!name.startsWith(RUN_FOLDER)) continue;
    const left = join(configDir, name);
    const info = await lstat(left).catch(() => undefined);
    if (info !== undefined && clock.now() - info.mtimeMs > LEFT_FOLDER_MS) await removeFolder(left);
  }
  return mkdtemp(join(configDir, RUN_FOLDER));
}

/**
 * The program's environment, built from nothing. Klyro's own four come last, so
 * a command cannot change them. Node gives every child its own process's
 * `NODE_V8_COVERAGE`, a folder to write to, unless the key is here.
 */
function programEnv({ platform }: BrokerDeps, { path, variables }: Plan, values: ReadonlyMap<string, string>, folder: string): Record<string, string | undefined> {
  const secrets = variables.map(({ variable, secret }) => {
    const value = values.get(secret);
    if (value === undefined) throw new Refusal(`the secret ${secret} has no value, so nothing was started; ${ASK}`);
    return [variable, value] as const;
  });
  return { ...Object.fromEntries(secrets), PATH: path, HOME: folder, TMPDIR: folder, LC_ALL: platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8", NODE_V8_COVERAGE: undefined };
}

/**
 * Runs `work` between the two lines of the audit log (src/egress/audit.ts). No
 * program gets a secret without the first one. `work` throws only when it
 * started nothing; how a started program ended is in what it gives.
 */
async function recorded({ stateDir, clock }: BrokerDeps, { session, ticket, command, variables }: Plan, stop: Stop, work: () => Promise<ProgramOver>): Promise<ProgramOver> {
  // No program got a secret yet, so a call that was stopped leaves no line.
  if (stop.came()) throw stopped();
  const audit = new SecretAudit({ stateDir, clock });
  const run = randomUUID();
  await audit.run({ run, session, ticket, command, secrets: [...new Set(variables.map(({ secret }) => secret))] }).catch(() => {
    // The error is dropped: its text names a path.
    throw new Refusal(`Klyro cannot write to its log of used secrets, so nothing was started; ${ASK}`);
  });
  let outcome: AuditOutcome = "not-started";
  try {
    const over = await work();
    outcome = over.outcome;
    return over;
  } finally {
    // The program did run, so the worker gets its result also without this line.
    await audit.end({ run, session, outcome }).catch(() => undefined);
  }
}

/** What a program wrote, not yet cleaned: only `cleaned` makes text of it. */
type Printed = Readonly<Record<"stdout" | "stderr", Buffer>>;

/** A run that is over: with the refusal the worker gets, or with the exit code and what the program wrote. */
type ProgramOver =
  | { readonly outcome: AuditOutcome; readonly refusal: Refusal }
  | { readonly outcome: number; readonly refusal?: undefined; readonly printed: Printed };

interface ProgramInputs {
  readonly values: ReadonlyMap<string, string>;
  readonly folder: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

async function runProgram(deps: BrokerDeps, plan: Plan, { values, folder, env }: ProgramInputs, stop: Stop): Promise<ProgramOver> {
  const { start = programStarter(), after = realAfter, goneWaitMs = GRACE_MS + GONE_WAIT_MS } = deps;
  const chunks: Record<"stdout" | "stderr", Buffer[]> = { stdout: [], stderr: [] };
  let bytes = 0;
  /** Why the program was ended, and so why nothing of its output is shown: a cut can leave a part of a value. */
  let ended: Refusal | undefined;
  let program: StartedProgram | undefined;
  const end = (why: Refusal, graceMs: number): void => {
    ended ??= why;
    program?.end(graceMs);
  };
  // The read of the store and the wait for the log can take long, and the file can be another one by now.
  const now = await fileAt(plan.program);
  if (now?.real !== plan.file.real || now.mark !== plan.file.mark) throw new Refusal(`the program changed while Klyro checked it, so it was not started; ${ASK}`);
  // Nothing is awaited from here to the start, so a signal that came before starts nothing.
  if (stop.came()) throw stopped();
  program = start(plan.program, plan.args, {
    cwd: folder,
    env,
    output: (chunk, stream = "stdout") => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) end(new Refusal("the program printed more than 1 MiB, so it was ended and nothing of the output is shown"), GRACE_MS);
      if (ended === undefined) chunks[stream].push(chunk);
    },
  });
  stop.whenStopped(() => end(stopped(), STOPPED_GRACE_MS));
  const cancel = after(RUN_LIMIT_MS, () => end(new Refusal("the program ran for more than 5 minutes, so it was ended and nothing of the output is shown"), GRACE_MS));
  const code = await program.done;
  cancel();
  await gone(program, goneWaitMs);
  if (code === undefined) return { outcome: "not-started", refusal: ended ?? new Refusal(`the program could not be started; ${ASK}`) };
  if (ended !== undefined) return { outcome: "ended", refusal: ended };
  return { outcome: code, printed: { stdout: Buffer.concat(chunks.stdout), stderr: Buffer.concat(chunks.stderr) } };
}

/** The output as the worker sees it: without terminal sequences, stored values and the passwords in them. */
function cleaned(printed: Printed, values: ReadonlyMap<string, string>): Pick<BrokerResult, "stdout" | "stderr"> {
  const stored = new StoredValues(values);
  const passwords = new StoredValues(passwordsOf(values));
  const shown = (bytes: Buffer): string => {
    const text = bytesAsText(bytes);
    // The whole values first: a line left out for a password alone could hide that a value spans that line and others.
    return passwords.cleanLines(stored.cleanLines(withoutTerminalSequences(text), text), text);
  };
  return { stdout: shown(printed.stdout), stderr: shown(printed.stderr) };
}

/** Waits until nothing of the program's group is left, for `waitMs` at most. The timer is a real one, not `after`'s, since it also keeps this process alive until what ignores SIGTERM got its SIGKILL. */
async function gone(program: StartedProgram, waitMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([program.gone, new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
  clearTimeout(timer);
}

// ---------------------------------------------------------------- the output

/** The password of each value that is a URL with one: a program can print it alone. No stored secret can have the names these get. */
function passwordsOf(values: ReadonlyMap<string, string>): Map<string, string> {
  const all = new Map<string, string>();
  for (const [name, value] of values) {
    for (const password of urlPasswords(value)) all.set(`${name} password ${all.size}`, password);
  }
  return all;
}

/** The password of a URL such as `postgres://user:<password>@host/db`, as written and percent-decoded. One with a bare `/`, `?` or `#` in it, which no URL may have, is read up to the last `@`. */
function urlPasswords(value: string): string[] {
  const written = [/^[a-z][a-z0-9+.-]*:\/\/[^/?#:]*:([^/?#]*)@/i, /^[a-z][a-z0-9+.-]*:\/\/[^/?#:]*:(.*)@/i].flatMap((url) => url.exec(value)?.[1] ?? []);
  const decoded = written.map((text) => text.replace(/(?:%[0-9a-f]{2})+/gi, (codes) => Buffer.from(codes.replaceAll("%", ""), "hex").toString("utf8")));
  return [...new Set([...written, ...decoded])].filter((password) => password.length >= SHORTEST_PASSWORD);
}
