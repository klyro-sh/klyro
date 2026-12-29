import { spawn as nodeSpawn } from "node:child_process";
import { lstat, readdir, readFile, realpath, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, matchesGlob, posix, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { isEntryFile } from "../changelog.js";
import { type After, type Clock, realAfter, systemClock } from "../clock.js";
import type { Runner, RunResult } from "../exec.js";
import { safeText } from "../text.js";
import { JOURNAL_NAME } from "./journal.js";
import { defuseMarkers, inline, isTestPath, sha } from "./report.js";
import { jsonProblem, schemaProblems } from "./problems.js";
import { type HighLoad, highLoad, type LoadWait, type ProveQueue, takeTurn, type Turn, TURN_ENV, TURN_HELD, waitForLoad, type WaitIo } from "./prove-queue.js";

/**
 * The revert check (SPEC "Quality gate", Proof): `klyro prove` runs the repo's
 * test command at the PR's head, where it must pass, then with the PR's
 * non-test files other than changelog entries put back to the merge base and
 * its test files kept, where it must fail. With `changedTests` in the settings
 * the PR's own test files run first, at the head and then without the change,
 * and the whole command runs without the change only when they do not fail
 * there. Plain code, no model. It runs in
 * the worker's own worktree, inside its sandbox, and puts every file back
 * however it ends: a journal in the worktree's git folder lets the next run
 * undo a run that was killed. Before its runs it waits for its turn on the
 * machine and for a calmer load (prove-queue.ts). A run that times out on a busy
 * machine says nothing: at the head it is started once more, and without the
 * change the proof ends with COULD_NOT_PROVE and no result. Where the settings
 * say that CI makes the proof (`ci`), it runs nothing and ends with PROVED_IN_CI.
 */

export const PROOF_SETTINGS = ".klyro/proof.json";
export { JOURNAL_NAME };
/** Output kept per run: only its end is ever shown. */
const TAIL_BYTES = 64 * 1024;
/** Lines of a failed run's output printed to the terminal. */
const TAIL_LINES = 40;
/** How long a stopped command's group has after SIGTERM before SIGKILL. */
export const KILL_GRACE_MS = 5_000;
/** The exit code of a proof that a busy machine kept from giving a result (EX_TEMPFAIL). */
export const COULD_NOT_PROVE = 75;
/** The exit code when the repo's proof is made in CI, so nothing ran here (EX_UNAVAILABLE). */
export const PROVED_IN_CI = 69;
const BASE_REF = /^origin\/[A-Za-z0-9._/-]+$/;

// ---------------------------------------------------------------- settings

/** An artifact's name in the settings. It goes into a printed line and from there into a command. */
const ARTIFACT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const settingsSchema = z.strictObject({
  version: z.literal(1),
  command: z.array(z.string().min(1, "must not be empty")).min(1).max(20),
  tests: z.array(z.string().min(1, "must not be empty")).min(1).max(50).optional(),
  /** Files that `tests` matches and that are no tests all the same. A list, so that each entry can stand on a line of its own. */
  notTests: z.array(z.string().min(1, "must not be empty")).min(1).max(200).optional(),
  timeoutMinutes: z.number().int().min(1).max(60).optional(),
  /** Runs only the test files whose paths `klyro prove` adds as its last arguments. It must pass when it finds no test in them. */
  changedTests: z.array(z.string().min(1, "must not be empty")).min(1).max(20).optional(),
  /** The proof is made by a CI job, which keeps the result file as this artifact: `klyro prove` runs no test here. */
  ci: z.strictObject({ artifact: z.string().regex(ARTIFACT_NAME, "must be a letter or digit, then up to 99 letters, digits, '.', '_' or '-'") }).optional(),
}).refine((s) => s.notTests === undefined || s.tests !== undefined, { path: ["notTests"], message: "needs tests, whose globs it takes files out of" });

export type ProofSettings = z.infer<typeof settingsSchema>;

/** The one parser of `.klyro/proof.json`: the settings, or what is wrong with them. */
export function parseProofSettings(text: string): { settings: ProofSettings } | { problem: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { problem: jsonProblem(error) };
  }
  const result = settingsSchema.safeParse(raw);
  if (!result.success) return { problem: schemaProblems(result.error).replaceAll("\n", " ") };
  return { settings: result.data };
}

// ---------------------------------------------------------- classification

export type ChangeStatus = "A" | "D" | "M";

export interface ChangedFile {
  readonly path: string;
  /** A: only at the head. D: only at the merge base. M: at both (a type change too). */
  readonly status: ChangeStatus;
}

export interface Classification {
  /** Changed paths the settings call tests: kept at the head for the reverted run. */
  readonly tests: readonly ChangedFile[];
  /** Every other changed path: put back to the merge base for the reverted run. */
  readonly reverted: readonly ChangedFile[];
}

/**
 * Parses `git diff --raw -z --no-renames` output. A submodule entry (mode
 * 160000 on either side) is dropped: it is neither a test nor reverted.
 */
export function parseRawDiff(text: string): ChangedFile[] {
  const parts = text.split("\0");
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i] ?? "";
    const path = parts[i + 1] ?? "";
    if (!meta.startsWith(":") || path === "") continue;
    const [oldMode, newMode, , , status] = meta.slice(1).split(" ");
    if (oldMode === "160000" || newMode === "160000") continue;
    const letter = (status ?? "M").charAt(0);
    files.push({ path, status: letter === "A" ? "A" : letter === "D" ? "D" : "M" });
  }
  return files;
}

/** Sorts changed files into tests and reverted: the `tests` globs without what `notTests` matches when the settings have them, `isTestPath` otherwise; changelog entries (`isEntryFile`) are in neither list. */
export function classify(files: readonly ChangedFile[], tests: readonly string[] | undefined, notTests: readonly string[] = []): Classification {
  const matches = (path: string, globs: readonly string[]) => globs.some((glob) => matchesGlob(path, glob));
  const isTest = (path: string) => (tests === undefined ? isTestPath(path) : matches(path, tests) && !matches(path, notTests));
  const sorted = files.filter((f) => !isEntryFile(f.path));
  return { tests: sorted.filter((f) => isTest(f.path)), reverted: sorted.filter((f) => !isTest(f.path)) };
}

/**
 * Why the proof is skipped, in this order, or undefined when it runs. First: every path to revert is a test by
 * `isTestPath` that `tests` and `notTests` leave out, such as a suite the test command does not run. No product code
 * changed then, so a run could show nothing. With any other file to revert, those suites are put back with it.
 */
export function skipReason(c: Classification): string | undefined {
  if (c.reverted.length > 0 && c.reverted.every((f) => isTestPath(f.path))) return "the PR changes only test files, and the settings leave some of them out, so there is nothing to prove";
  if (!c.tests.some((f) => f.status !== "D")) return "the PR adds or changes no test file";
  if (c.reverted.length === 0) return "the PR changes only test files, so there is nothing to revert";
  return undefined;
}

/** With more changed test files than this, there is no run of them by themselves. */
const MAX_CHANGED_TESTS = 100;
/** Files that decide which dependencies are installed. */
const DEPENDENCY_FILES = new Set(["package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"]);

export interface ChangedTestsRun {
  /** The setting `changedTests`: what every text names. */
  readonly command: readonly string[];
  /** The test files that exist at the head, in git's order. */
  readonly files: readonly string[];
  /** The program and its arguments: the setting, then the files. */
  readonly argv: readonly string[];
}

/**
 * The run of the PR's own test files, or undefined when there is none. A path that starts with `-` could be read as
 * an option. With a manifest or lockfile among the files to revert, the old code would run on the head's
 * dependencies, since this command installs nothing, and could fail for that alone.
 */
export function changedTestsRun(settings: ProofSettings, classes: Classification): ChangedTestsRun | undefined {
  const command = settings.changedTests;
  if (command === undefined) return undefined;
  const files = classes.tests.filter((f) => f.status !== "D").map((f) => f.path);
  if (files.length === 0 || files.length > MAX_CHANGED_TESTS) return undefined;
  if (files.some((path) => path.startsWith("-"))) return undefined;
  if (classes.reverted.some((f) => DEPENDENCY_FILES.has(posix.basename(f.path)))) return undefined;
  return { command, files, argv: [...command, ...files] };
}

// ------------------------------------------------------------------ runner

export type Spawn = typeof nodeSpawn;
export type Kill = (pid: number, signal?: NodeJS.Signals | 0) => void;

export interface GroupRun {
  readonly code: number;
  readonly timedOut: boolean;
  /** The last 64 KiB of stdout and stderr together. */
  readonly output: string;
}

export interface GroupHandle {
  /** The process group's id, or undefined when the command could not start. */
  readonly pgid: number | undefined;
  readonly done: Promise<GroupRun>;
  /** Stops the group: SIGTERM, then SIGKILL after the grace. */
  stop(): void;
}

export interface GroupOptions {
  readonly spawn: Spawn;
  readonly after: After;
  readonly kill: Kill;
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}

const killGroup = (kill: Kill, pgid: number, signal: NodeJS.Signals) => {
  try {
    kill(-pgid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
};

/**
 * Runs a command without a shell in its own process group, stdin closed,
 * keeping only the end of its output. On timeout or `stop()` the group gets
 * SIGTERM, then SIGKILL after the grace. Once the command itself exits, what
 * is left of its group is killed, so nothing it started outlives the run.
 */
export function runGroup(options: GroupOptions): GroupHandle {
  const [program, ...args] = options.command;
  let tail = Buffer.alloc(0);
  const keep = (chunk: Buffer) => {
    tail = Buffer.concat([tail, chunk]);
    if (tail.length > TAIL_BYTES) tail = tail.subarray(tail.length - TAIL_BYTES);
  };
  const child = options.spawn(program ?? "", args, { cwd: options.cwd, env: options.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const pgid = child.pid;
  let timedOut = false;
  let stopping = false;
  let cancelGrace: (() => void) | undefined;
  const stop = () => {
    if (stopping || pgid === undefined) return;
    stopping = true;
    killGroup(options.kill, pgid, "SIGTERM");
    cancelGrace = options.after(KILL_GRACE_MS, () => killGroup(options.kill, pgid, "SIGKILL"));
  };
  const cancelTimeout = options.after(options.timeoutMs, () => {
    timedOut = true;
    stop();
  });
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  const done = new Promise<GroupRun>((resolveRun) => {
    let code = 1;
    child.on("error", (error: NodeJS.ErrnoException) => {
      cancelTimeout();
      keep(Buffer.from(`${program}: ${error.code === "ENOENT" ? "not found" : error.message}\n`));
      if (pgid === undefined) resolveRun({ code: 127, timedOut: false, output: tail.toString("utf8") });
    });
    child.on("exit", (exitCode, signal) => {
      code = exitCode ?? (signal !== null ? 128 + signalNumber(signal) : 1);
      cancelTimeout();
      if (pgid !== undefined) killGroup(options.kill, pgid, "SIGKILL");
    });
    child.on("close", () => {
      cancelGrace?.();
      resolveRun({ code, timedOut, output: tail.toString("utf8") });
    });
  });
  return { pgid, done, stop };
}

const SIGNAL_NUMBERS: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
const signalNumber = (signal: NodeJS.Signals) => SIGNAL_NUMBERS[signal] ?? 0;

// ----------------------------------------------------------------- journal

const journalSchema = z.strictObject({
  version: z.literal(1),
  pid: z.number().int().positive(),
  // Never 1 or less: kill(-1) would reach every process the user owns.
  pgid: z.number().int().min(2).nullable(),
  head: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/),
  paths: z.array(z.string().min(1)).max(100_000),
});

export type Journal = z.infer<typeof journalSchema>;

/** Why a path from a journal cannot be used in this worktree, or undefined. */
async function journalPathProblem(top: string, realTop: string, path: string): Promise<string | undefined> {
  if (isAbsolute(path)) return `${path} is absolute`;
  if (path.split(/[\\/]/).includes("..")) return `${path} has a .. segment`;
  const full = resolve(top, path);
  if (!inside(top, full)) return `${path} is outside the worktree`;
  // The deepest folder that exists must be inside the worktree by its real name too: a linked folder could lead out.
  let dir = dirname(full);
  for (;;) {
    const real = await realpath(dir).catch(() => undefined);
    if (real !== undefined) return inside(realTop, real) || real === realTop ? undefined : `${path} leads outside the worktree`;
    if (dir === top || dirname(dir) === dir) return undefined;
    dir = dirname(dir);
  }
}

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
};

/** Reads the journal: undefined when there is none, or the reason it is refused. */
export async function readJournal(file: string, top: string): Promise<Journal | undefined> {
  const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw new Error(`${file} cannot be read: ${error.message}`);
  });
  if (text === undefined) return undefined;
  const refuse = (why: string) => new Error(`${file} is not a journal klyro prove can use (${safeText(why)}); check the worktree with \`git status\`, put it back with \`git restore --source=HEAD --worktree .\` if needed, and delete the file`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw refuse(jsonProblem(error));
  }
  const parsed = journalSchema.safeParse(raw);
  if (!parsed.success) throw refuse(schemaProblems(parsed.error).replaceAll("\n", " "));
  const realTop = await realpath(top);
  for (const path of parsed.data.paths) {
    const problem = await journalPathProblem(top, realTop, path);
    if (problem !== undefined) throw refuse(problem);
  }
  return parsed.data;
}

/** Writes the journal to a temporary name, then renames it, so a reader never sees half of it. */
export async function writeJournal(file: string, journal: Journal): Promise<void> {
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(journal)}\n`, { mode: 0o600 });
  await rename(temp, file);
}

// -------------------------------------------------------------------- prove

export type Outcome = "skipped" | "invalid" | "head-failed" | "proved" | "not-proved";

export interface RunRecord {
  readonly code: number;
  readonly timedOut: boolean;
  readonly seconds: number;
}

/** The runs of a proof, in the order they happen. */
export interface ProofRuns {
  /** The whole test command at the head. */
  head?: RunRecord;
  /** The changed test files by themselves, at the head. */
  filesAtHead?: RunRecord;
  /** The changed test files by themselves, without the change. */
  filesReverted?: RunRecord;
  /** The whole test command without the change. */
  reverted?: RunRecord;
}

export interface ProofResult {
  readonly version: 1;
  readonly head: string;
  readonly mergeBase: string;
  readonly base: string;
  readonly command: readonly string[];
  readonly tests: readonly string[];
  readonly reverted: readonly string[];
  readonly outcome: Outcome;
  readonly reason?: string;
  /** The setting `changedTests`, on a result with runs, when the settings have it. */
  readonly changedTests?: readonly string[];
  readonly runs: Readonly<ProofRuns>;
}

// ------------------------------------------------------- shared decisions

/**
 * What git says the proof must do for a PR, decided the same way by `klyro
 * prove` (in the worktree) and by `klyro check report --kind proof` (in
 * Klyro's checked copy): skip it, call the settings invalid, or run it.
 */
export type ProofPlan =
  | { readonly kind: "skipped"; readonly reason: string; readonly command: readonly string[]; readonly tests: readonly string[]; readonly reverted: readonly string[] }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "run"; readonly settings: ProofSettings; readonly classes: Classification };

/** git called with one argument only, so `prove`'s git and the checked copy's both fit. */
export type PlanGit = (args: readonly string[]) => Promise<RunResult>;

export const NO_SETTINGS_REASON = `no ${PROOF_SETTINGS} at the merge base, so the test command is unknown`;

/**
 * Reads the settings at the merge base and the PR's changed files, and
 * decides the plan. Throws when git cannot read either: that is never a skip.
 */
export async function proofPlan(git: PlanGit, mergeBase: string, head: string): Promise<ProofPlan> {
  const listed = await git(["ls-tree", "-z", mergeBase, "--", PROOF_SETTINGS]);
  if (listed.code !== 0) throw new Error(`git ls-tree failed at the merge base: ${safeText(listed.stderr.trim())}`);
  if (listed.stdout === "") return { kind: "skipped", reason: NO_SETTINGS_REASON, command: [], tests: [], reverted: [] };
  const blob = await git(["cat-file", "blob", `${mergeBase}:${PROOF_SETTINGS}`]);
  const parsed = blob.code === 0 ? parseProofSettings(blob.stdout) : { problem: `not a file (${blob.stderr.trim()})` };
  if ("problem" in parsed) return { kind: "invalid", reason: `${PROOF_SETTINGS} at the merge base is invalid: ${parsed.problem}` };
  const settings = parsed.settings;
  const diff = await git(["diff", "--raw", "-z", "--no-renames", "--no-ext-diff", "--ignore-submodules=dirty", mergeBase, head]);
  if (diff.code !== 0) throw new Error(`git diff failed: ${safeText(diff.stderr.trim())}`);
  const classes = classify(parseRawDiff(diff.stdout), settings.tests, settings.notTests);
  const skip = skipReason(classes);
  if (skip !== undefined) return { kind: "skipped", reason: skip, command: settings.command, tests: classes.tests.map((f) => f.path), reverted: classes.reverted.map((f) => f.path) };
  return { kind: "run", settings, classes };
}

export type RunOutcome = Extract<Outcome, "head-failed" | "proved" | "not-proved">;

/**
 * The outcome the runs give, or undefined when no run of `prove` ends with
 * them, such as no head run, or a reverted run after a head run that failed.
 * SPEC "Quality gate" has the table.
 */
export function outcomeOfRuns(runs: Readonly<ProofRuns>): RunOutcome | undefined {
  const { head, filesAtHead, filesReverted, reverted } = runs;
  const failed = (run: RunRecord) => run.code !== 0 || run.timedOut;
  if (head === undefined) return undefined;
  if (failed(head)) return filesAtHead === undefined && filesReverted === undefined && reverted === undefined ? "head-failed" : undefined;
  // A proof whose changed tests time out at the head ends with no result.
  if (filesAtHead?.timedOut === true) return undefined;
  const filesPassed = filesAtHead !== undefined && !failed(filesAtHead);
  if (filesReverted !== undefined) {
    if (!filesPassed) return undefined;
    if (failed(filesReverted)) return reverted === undefined ? "proved" : undefined;
    if (reverted === undefined) return undefined;
  } else {
    // Runs that end at the head after it passed: a tracked file changed.
    if (reverted === undefined) return "head-failed";
    if (filesPassed) return undefined;
  }
  return failed(reverted) ? "proved" : "not-proved";
}

const runRecordSchema = z.strictObject({ code: z.number().int(), timedOut: z.boolean(), seconds: z.number().int().min(0) });
const proofResultSchema = z.strictObject({
  version: z.literal(1),
  head: sha,
  mergeBase: sha,
  base: z.string().regex(BASE_REF, "must be origin/<branch>"),
  command: z.array(z.string()).max(20),
  tests: z.array(z.string()).max(100_000),
  reverted: z.array(z.string()).max(100_000),
  outcome: z.enum(["skipped", "invalid", "head-failed", "proved", "not-proved"]),
  reason: z.string().max(2000).optional(),
  changedTests: z.array(z.string()).max(20).optional(),
  runs: z.strictObject({ head: runRecordSchema.optional(), filesAtHead: runRecordSchema.optional(), filesReverted: runRecordSchema.optional(), reverted: runRecordSchema.optional() }),
});

/** Parses a result file `klyro prove` wrote, listing every problem at once. */
export function parseProofResult(text: string): { result: ProofResult } | { problems: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { problems: [jsonProblem(error)] };
  }
  const parsed = proofResultSchema.safeParse(raw);
  if (!parsed.success) return { problems: [schemaProblems(parsed.error)] };
  const { reason, changedTests, runs, ...rest } = parsed.data;
  return {
    result: {
      ...rest,
      ...(reason !== undefined ? { reason } : {}),
      ...(changedTests !== undefined ? { changedTests } : {}),
      runs: {
        ...(runs.head !== undefined ? { head: runs.head } : {}),
        ...(runs.filesAtHead !== undefined ? { filesAtHead: runs.filesAtHead } : {}),
        ...(runs.filesReverted !== undefined ? { filesReverted: runs.filesReverted } : {}),
        ...(runs.reverted !== undefined ? { reverted: runs.reverted } : {}),
      },
    },
  };
}

const AGAIN = "; run klyro prove again on this head and report its file";

const sameWords = (a: readonly string[] | undefined, b: readonly string[] | undefined) =>
  a === undefined || b === undefined ? a === b : a.length === b.length && a.every((word, i) => word === b[i]);

/** Every path in one list and not the other. */
function pathsThatDiffer(a: readonly string[], b: readonly string[]): string[] {
  const inA = new Set(a);
  const inB = new Set(b);
  return [...a.filter((p) => !inB.has(p)), ...b.filter((p) => !inA.has(p))];
}

/**
 * Why a result cannot be reported against git's plan, or undefined. Only
 * `runs` is taken on the worker's word; everything else must match git.
 */
export function proofRefusal(result: ProofResult, plan: ProofPlan): string | undefined {
  if (plan.kind === "skipped") {
    if (result.outcome !== "skipped" || result.reason !== plan.reason) return `git finds the proof skipped (${plan.reason}), but the result does not say so${AGAIN}`;
    return undefined;
  }
  if (plan.kind === "invalid") {
    if (result.outcome !== "invalid") return `git finds ${PROOF_SETTINGS} at the merge base invalid, but the result's outcome is ${result.outcome}${AGAIN}`;
    return undefined;
  }
  if (result.outcome === "skipped" || result.outcome === "invalid") {
    return `git finds test and non-test changes and valid ${PROOF_SETTINGS} settings at the merge base, so the proof is not ${result.outcome}${AGAIN}`;
  }
  if (!sameWords(result.command, plan.settings.command)) {
    return `the result's command is not the test command in ${PROOF_SETTINGS} at the merge base${AGAIN}`;
  }
  if (!sameWords(result.changedTests, plan.settings.changedTests)) {
    return `the result's changedTests is not the one in ${PROOF_SETTINGS} at the merge base${AGAIN}`;
  }
  const differ = [
    ...pathsThatDiffer(result.tests, plan.classes.tests.map((f) => f.path)),
    ...pathsThatDiffer(result.reverted, plan.classes.reverted.map((f) => f.path)),
  ];
  if (differ.length > 0) {
    const named = safeText(differ.slice(0, 5).join(", ")) + (differ.length > 5 ? ` and ${differ.length - 5} more` : "");
    return `the result's test and reverted files differ from git's (${named})${AGAIN}`;
  }
  const files = changedTestsRun(plan.settings, plan.classes);
  if (files === undefined && result.runs.filesAtHead !== undefined) return `the result has a run of the changed tests by themselves, which git's files and the settings do not allow${AGAIN}`;
  if (files !== undefined && result.runs.reverted !== undefined && result.runs.filesAtHead === undefined) return `the result has no run of the changed tests by themselves, which must come before every test runs without the change${AGAIN}`;
  if (outcomeOfRuns(result.runs) !== result.outcome) return `the outcome ${result.outcome} does not follow from its runs${AGAIN}`;
  return undefined;
}

export interface ProofSettlement {
  readonly state: "success" | "failure";
  readonly description: string;
  readonly problems: readonly string[];
}

/** The test command as the status and the body show it: one line, no backticks. Backticks go first, so none can split a marker or a mention that inline must catch. */
const commandText = (command: readonly string[]) => inline(command.join(" ").replaceAll("`", ""), 60);

/**
 * The `klyro/proof` status for a result `proofRefusal` accepted. Every word
 * is Klyro's own, from the plan and the runs; the result's reason is never used.
 */
export function settleProof(result: ProofResult, plan: ProofPlan): ProofSettlement {
  const done = (state: "success" | "failure", description: string): ProofSettlement => ({ state, description, problems: state === "success" ? [] : [description] });
  if (plan.kind === "skipped") return done("success", `Skipped: ${plan.reason}`);
  if (plan.kind === "invalid") return done("failure", `Invalid: ${PROOF_SETTINGS} at the merge base is invalid`);
  const cmd = commandText(plan.settings.command);
  const filesCmd = commandText(plan.settings.changedTests ?? []);
  const { head, filesAtHead, filesReverted, reverted } = result.runs;
  switch (result.outcome) {
    case "proved": {
      const n = plan.classes.reverted.length;
      // Every test runs without the change only when the changed ones gave no answer.
      const [by, run] = reverted === undefined ? [filesCmd, filesReverted] : [cmd, reverted];
      return done("success", `Proved: \`${by}\` fails without the change (${n} file${n === 1 ? "" : "s"} reverted)${run?.timedOut === true ? " (timed out without the change)" : ""}`);
    }
    case "not-proved":
      return done("failure", `Not proved: \`${cmd}\` passes without the change, so no test depends on it`);
    default:
      if (head?.timedOut === true) return done("failure", `Head failed: \`${cmd}\` timed out at the head`);
      if (head !== undefined && head.code !== 0) return done("failure", `Head failed: \`${cmd}\` fails at the head`);
      return done("failure", `Head failed: \`${filesAtHead === undefined ? cmd : filesCmd}\` changes tracked files at the head`);
  }
}

const pathList = (paths: readonly string[]) => {
  if (paths.length === 0) return "0";
  const shownPaths = paths.slice(0, 10).map((p) => inline(p.replaceAll("`", ""), 200));
  return `${paths.length} (${shownPaths.join(", ")}${paths.length > 10 ? ` and ${paths.length - 10} more` : ""})`;
};

const runText = (run: RunRecord) => `exit ${run.code} in ${run.seconds} s${run.timedOut ? ", timed out" : ""}`;

/** The `### Proof` block a report writes into the PR body's `## Security and review` section. */
export function renderProofBlock(result: ProofResult, plan: ProofPlan, head: string): string {
  const settlement = settleProof(result, plan);
  const verdict = plan.kind === "skipped" ? "skipped" : settlement.state === "success" ? "passed" : "not passed";
  const lines = [`### Proof: ${verdict} on ${head.slice(0, 7)}`, "", `- ${inline(settlement.description, 300)}`];
  const command = plan.kind === "run" ? plan.settings.command : plan.kind === "skipped" ? plan.command : [];
  if (command.length > 0) lines.push(`- Test command: \`${commandText(command)}\``);
  if (plan.kind === "run") {
    const files = changedTestsRun(plan.settings, plan.classes);
    if (files !== undefined && result.runs.filesAtHead !== undefined) {
      lines.push(`- Changed tests first: \`${commandText(files.command)}\` with ${files.files.length} file${files.files.length === 1 ? "" : "s"}`);
    }
    lines.push(`- Tests kept at the head: ${pathList(plan.classes.tests.map((f) => f.path))}`);
    lines.push(`- Files reverted to ${result.mergeBase.slice(0, 7)}: ${pathList(plan.classes.reverted.map((f) => f.path))}`);
    const runs = [
      ...(result.runs.head !== undefined ? [`head ${runText(result.runs.head)}`] : []),
      ...(result.runs.filesAtHead !== undefined ? [`changed tests at the head ${runText(result.runs.filesAtHead)}`] : []),
      ...(result.runs.filesReverted !== undefined ? [`changed tests without the change ${runText(result.runs.filesReverted)}`] : []),
      ...(result.runs.reverted !== undefined ? [`without the change ${runText(result.runs.reverted)}`] : []),
    ];
    if (runs.length > 0) lines.push(`- Runs: ${runs.join("; ")}`);
  }
  if (plan.kind === "invalid") lines.push(`- Problem: ${inline(plan.reason, 400)}`);
  // Last, over the whole block, so no field or pair of fields can form one of Klyro's markers.
  return defuseMarkers(lines.join("\n"));
}

/** Subscribes to SIGINT, SIGTERM and SIGHUP; returns the unsubscribe. */
export type OnSignals = (handler: (signal: NodeJS.Signals) => void) => () => void;

export const processSignals: OnSignals = (handler) => {
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const s of signals) process.on(s, handler);
  return () => {
    for (const s of signals) process.off(s, handler);
  };
};

export interface ProveDeps {
  readonly run: Runner;
  readonly env: NodeJS.ProcessEnv;
  readonly spawn?: Spawn;
  readonly after?: After;
  readonly clock?: Clock;
  readonly kill?: Kill;
  readonly signals?: OnSignals;
  readonly pid?: number;
  /** The machine's queue of proofs and its load; without it, `prove` neither queues nor waits. */
  readonly queue?: ProveQueue;
  readonly out: (line: string) => void;
}

export interface ProveOptions {
  readonly dir: string;
  readonly base?: string;
  readonly out?: string;
  readonly restore?: boolean;
  /** Runs the proof on this machine also where the settings say that CI makes it. */
  readonly here?: boolean;
}

/** What `klyro prove` ends with: the exit code, and the result when one was written. */
export interface ProveEnd {
  readonly code: number;
  readonly result?: ProofResult;
}

const EXIT_ON: Record<string, number> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

type Git = (args: readonly string[], input?: string) => Promise<RunResult>;

const shown = (command: readonly string[]) => safeText(command.join(" "));
const list = (paths: readonly string[]) => safeText(paths.slice(0, 10).join(", ") + (paths.length > 10 ? ` and ${paths.length - 10} more` : ""));
const splitZ = (text: string) => text.split("\0").filter((f) => f !== "");

/** Paths from `git status --porcelain -z`, without the two status letters. */
const statusPaths = (text: string) => splitZ(text).map((entry) => entry.slice(3));

export async function prove(options: ProveOptions, deps: ProveDeps): Promise<ProveEnd> {
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  const clock = deps.clock ?? systemClock;
  const say = (line: string) => deps.out(line);
  // Whoever started this set the variable: a proof whose test command runs `klyro prove`, or the CI job that makes the
  // proof. It means two things: no queue and no load wait, and a run also where `ci` hands the proof to CI, as with --here.
  const turnHeld = deps.env[TURN_ENV] === TURN_HELD;
  const queue = turnHeld ? undefined : deps.queue;

  if (options.restore === true) {
    if (options.base !== undefined || options.out !== undefined || options.here === true) throw new Error("--restore takes only --dir");
  } else {
    if (options.base === undefined) throw new Error("--base is required: the PR's base branch as origin/<branch> (the `base:` line of `klyro change view <change>`), fetched with `klyro worker fetch`");
    if (!BASE_REF.test(options.base)) throw new Error(`--base must be origin/<branch>, such as origin/main, not "${safeText(options.base)}"`);
    if (options.out === undefined) throw new Error("--out is required: a file outside the worktree for the result");
  }

  const dir = resolve(options.dir);
  const plainGit = (cwd: string): Git => (args, input) =>
    deps.run("git", ["-C", cwd, "-c", "core.quotePath=false", "-c", "core.hooksPath=/dev/null", ...args], { env: deps.env, timeoutMs: 120_000, ...(input !== undefined ? { input } : {}) });
  const topResult = await plainGit(dir)(["rev-parse", "--show-toplevel", "--absolute-git-dir"]);
  if (topResult.code !== 0) throw new Error(`${safeText(dir)} is not a git worktree: ${safeText(topResult.stderr.trim())}`);
  const [top = "", gitDir = ""] = topResult.stdout.trim().split("\n");
  const git = plainGit(top);
  const journalFile = join(gitDir, JOURNAL_NAME);

  if (options.out !== undefined) {
    const out = resolve(options.out);
    const realTop = await realpath(top);
    const realOut = join(await realpath(dirname(out)).catch(() => dirname(out)), basename(out));
    if (out === top || inside(top, out) || realOut === realTop || inside(realTop, realOut)) {
      throw new Error(`--out ${safeText(out)} is inside the worktree, where it could be committed; write it to the temp folder instead`);
    }
  }

  // A journal first: a run going on, or one that was killed.
  const journal = await readJournal(journalFile, top);
  if (journal !== undefined) {
    if (alive(kill, journal.pid)) throw new Error(`another klyro prove is running (pid ${journal.pid}); wait for it, or, once you are sure it is gone, check the worktree and delete ${journalFile}`);
    if (journal.pgid !== null) killGroup(kill, journal.pgid, "SIGKILL");
    const restored = await restoreFiles(git, top, journal.head, journal.paths);
    if (restored.problem !== undefined) throw new Error(`the worktree could not be restored from ${journalFile}: ${restored.problem}`);
    await unlink(journalFile).catch(() => undefined);
    say(`Restored ${journal.paths.length} file${journal.paths.length === 1 ? "" : "s"} to ${journal.head.slice(0, 7)} from an interrupted klyro prove.`);
  }
  if (options.restore === true) {
    if (journal === undefined) say("Nothing to restore: no interrupted klyro prove.");
    return { code: 0 };
  }
  const base = options.base ?? "";
  const outFile = resolve(options.out ?? "");

  const dirty = await git(["status", "--porcelain", "-z", "--untracked-files=normal", "--ignore-submodules=dirty"]);
  if (dirty.code !== 0) throw new Error(`git status failed in ${safeText(top)}: ${safeText(dirty.stderr.trim())}`);
  if (dirty.stdout !== "") throw new Error(`the worktree has changes or files that are not committed (${list(statusPaths(dirty.stdout))}); commit or remove them first, so every file can be put back`);

  const headResult = await git(["rev-parse", "--verify", "HEAD^{commit}"]);
  const baseResult = await git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  if (baseResult.code !== 0) throw new Error(`${safeText(base)} does not resolve here; fetch it with \`klyro worker fetch\``);
  if (headResult.code !== 0) throw new Error(`HEAD does not resolve in ${safeText(top)}: ${safeText(headResult.stderr.trim())}`);
  const head = headResult.stdout.trim();
  const mb = await git(["merge-base", base, "HEAD"]);
  if (mb.code !== 0) {
    // A `git fetch --depth` anywhere in the clone makes it shallow and cuts the history the merge base is in.
    const shallow = (await git(["rev-parse", "--is-shallow-repository"])).stdout.trim() === "true";
    throw new Error(`${safeText(base)} and HEAD have no merge base${shallow ? "; the clone is shallow: run `klyro worker fetch`, which fetches its full history, and prove again" : ""}`);
  }
  const mergeBase = mb.stdout.trim();

  const write = async (result: ProofResult, code: number, line: string): Promise<ProveEnd> => {
    await writeFile(outFile, `${JSON.stringify(result, null, 2)}\n`);
    say(line);
    return { code, result };
  };
  const partial = { version: 1 as const, head, mergeBase, base };

  const plan = await proofPlan((args) => git(args), mergeBase, "HEAD");
  if (plan.kind === "invalid") {
    return write({ ...partial, command: [], tests: [], reverted: [], outcome: "invalid", reason: plan.reason, runs: {} }, 1, `Invalid: ${safeText(plan.reason)}`);
  }
  if (plan.kind === "skipped") {
    const { reason, command, tests, reverted } = plan;
    return write({ ...partial, command, tests, reverted, outcome: "skipped", reason, runs: {} }, 0, `Skipped: ${reason}.`);
  }
  const { settings, classes } = plan;
  if (settings.ci !== undefined && options.here !== true && !turnHeld) {
    say(`This repo's proof is made in CI, so no test runs here. Take the result of the pull request's head from the artifact ${settings.ci.artifact} of its CI run; use --here only when your manager says so.`);
    return { code: PROVED_IN_CI };
  }
  const command = settings.command;
  const files = changedTestsRun(settings, classes);
  const record = { ...partial, command, ...(settings.changedTests !== undefined ? { changedTests: settings.changedTests } : {}), tests: classes.tests.map((f) => f.path), reverted: classes.reverted.map((f) => f.path) };
  /** The outcome the runs so far give: `prove` never ends with runs `outcomeOfRuns` refuses. */
  const outcomeOf = (runs: Readonly<ProofRuns>): RunOutcome => {
    const outcome = outcomeOfRuns(runs);
    if (outcome === undefined) throw new Error("klyro prove ended with runs that give no outcome; this is a bug in Klyro");
    return outcome;
  };

  const headTree = await git(["ls-tree", "-r", "-z", "--name-only", "--full-tree", "HEAD"]);
  if (headTree.code !== 0) throw new Error(`git ls-tree failed at HEAD: ${safeText(headTree.stderr.trim())}`);
  const headFiles = new Set(splitZ(headTree.stdout));
  const headDirs = new Set([...headFiles].flatMap(ancestors));
  const refusal = await precheck(top, classes.reverted, headFiles, headDirs);
  if (refusal !== undefined) throw new Error(`${refusal}; nothing was changed. Move it out of the way and run klyro prove again`);

  const timeoutMs = (settings.timeoutMinutes ?? 10) * 60_000;
  const state: Journal = { version: 1, pid: deps.pid ?? process.pid, pgid: null, head, paths: record.reverted };
  let interrupted: NodeJS.Signals | undefined;
  let active: GroupHandle | undefined;
  let turn: Turn | undefined;
  const unsubscribe = (deps.signals ?? processSignals)((signal) => {
    interrupted ??= signal;
    active?.stop();
  });
  try {
    await writeJournal(journalFile, state);
    const io: WaitIo = { say, interrupted: () => interrupted !== undefined };
    /** Ends a run a signal stopped while it waited: nothing is reverted then, so no file is touched. */
    const finishWait = async (signal: NodeJS.Signals): Promise<ProveEnd> => {
      await unlink(journalFile).catch(() => undefined);
      say(`Interrupted by ${signal} while waiting; nothing was reverted.`);
      return { code: EXIT_ON[signal] ?? 1 };
    };
    /** Runs one command. `busy` is there when it timed out on a busy machine: the load at its end, or the one the wait before it gave up at. */
    const runOnce = async (argv: readonly string[], waited: LoadWait): Promise<{ run: GroupRun; rec: RunRecord; busy?: HighLoad }> => {
      const started = clock.now();
      const handle = runGroup({ spawn: deps.spawn ?? nodeSpawn, after: deps.after ?? realAfter, kill, command: argv, cwd: top, env: { ...deps.env, [TURN_ENV]: TURN_HELD }, timeoutMs });
      active = handle;
      if (handle.pgid !== undefined) await writeJournal(journalFile, { ...state, pgid: handle.pgid });
      if (interrupted !== undefined) handle.stop();
      const run = await handle.done;
      active = undefined;
      const highAtEnd = run.timedOut && queue !== undefined ? highLoad(queue) : undefined;
      const busy = highAtEnd ?? (run.timedOut && waited.ended === "busy" ? waited.high : undefined);
      // The group is gone: a recovery must not kill its id once the system gives it to another group.
      if (handle.pgid !== undefined) await writeJournal(journalFile, state);
      return { run, rec: { code: run.code, timedOut: run.timedOut, seconds: Math.round((clock.now() - started) / 1000) }, ...(busy !== undefined ? { busy } : {}) };
    };
    const finishInterrupted = async (signal: NodeJS.Signals): Promise<ProveEnd> => {
      const restored = await restoreFiles(git, top, head, record.reverted);
      if (restored.problem !== undefined) {
        say(`Interrupted by ${signal}, and the worktree could not be restored: ${restored.problem}. The journal ${journalFile} is kept; run \`klyro prove --restore\`.`);
        return { code: 1 };
      }
      await unlink(journalFile).catch(() => undefined);
      say(`Interrupted by ${signal}; the worktree is restored.`);
      return { code: EXIT_ON[signal] ?? 1 };
    };

    /** Why a run that timed out on a busy machine says nothing. */
    const whileBusy = (ran: readonly string[], where: string, high: HighLoad) =>
      `${shown(ran)} timed out ${where} while the machine was busy (load average ${high.load.toFixed(2)} on ${high.cores} cores). This says nothing about the change; run klyro prove again later.`;
    /** Ends a proof whose run timed out and says nothing: no result, and none an earlier proof left. The worktree is the head's by now. */
    const couldNotProve = async (why: string, output: string): Promise<ProveEnd> => {
      await unlink(journalFile).catch(() => undefined);
      const kept = await rm(outFile, { force: true }).then(() => undefined, (error: unknown) => (error as Error).message);
      say(`Could not prove now: ${why}`);
      if (kept !== undefined) say(`What is at --out ${safeText(outFile)} is not from this proof and could not be removed (${safeText(kept)}); do not report it.`);
      printTail(say, output);
      return { code: COULD_NOT_PROVE };
    };

    // Without a queue the load is not read, so no run counts as one on a busy machine.
    let waited: LoadWait = { ended: "unknown" };
    if (queue !== undefined) {
      turn = await takeTurn(queue, io);
      waited = await waitForLoad(queue, io);
      if (interrupted !== undefined) return await finishWait(interrupted);
      const moved = await changedWhileWaiting(git, head, "normal");
      if (interrupted !== undefined) return await finishWait(interrupted);
      if (moved !== undefined) {
        await unlink(journalFile).catch(() => undefined);
        throw new Error(`${moved} while klyro prove waited, so nothing was run; run klyro prove again`);
      }
    }

    // The head run.
    let first = await runOnce(command, waited);
    if (interrupted !== undefined) return await finishInterrupted(interrupted);
    if (first.busy !== undefined && queue !== undefined) {
      const { busy } = first;
      say("Timed out while the machine was busy; running it once more when the load has fallen.");
      waited = await waitForLoad(queue, io);
      if (interrupted !== undefined) return await finishWait(interrupted);
      const moved = await changedWhileWaiting(git, head, "no");
      if (interrupted !== undefined) return await finishWait(interrupted);
      if (moved !== undefined) {
        await unlink(journalFile).catch(() => undefined);
        throw new Error(`${moved} since the head run that timed out, so it was not run again; check the worktree with \`git status\`, then run klyro prove again`);
      }
      first = await runOnce(command, waited);
      if (interrupted !== undefined) return await finishInterrupted(interrupted);
      // Only the wait counts here: a change that hangs may load the machine itself, and must not hide behind that.
      if (first.run.timedOut && waited.ended !== "calm") return await couldNotProve(whileBusy(command, "at the head", first.busy ?? waited.high ?? busy), first.run.output);
    }
    const runs: ProofRuns = { head: first.rec };
    const headFailed = async (reason: string, output: string | undefined): Promise<ProveEnd> => {
      await unlink(journalFile).catch(() => undefined);
      const end = await write({ ...record, outcome: outcomeOf(runs), reason, runs }, 1, `Head failed: ${reason}`);
      if (output !== undefined) printTail(say, output);
      return end;
    };
    if (first.run.timedOut) return await headFailed(`\`${shown(command)}\` timed out at the head after ${timeoutMs / 60_000} min`, first.run.output);
    if (first.run.code !== 0) return await headFailed(`\`${shown(command)}\` fails at the head`, first.run.output);
    if (queue !== undefined) {
      // Before the checks below, so nothing waits between them and the revert.
      waited = await waitForLoad(queue, io);
      if (interrupted !== undefined) return await finishWait(interrupted);
    }
    /** Ends the proof when a run at the head changed a tracked file; undefined when none did. */
    const headChanged = async (ran: readonly string[], after: string): Promise<ProveEnd | undefined> => {
      const changed = await git(["status", "--porcelain", "-z", "--untracked-files=no", "--ignore-submodules=dirty"]);
      if (changed.code !== 0) {
        await unlink(journalFile).catch(() => undefined);
        throw new Error(`git status failed after ${after}, so nothing was reverted: ${safeText(changed.stderr.trim())}`);
      }
      return changed.stdout === "" ? undefined : headFailed(`\`${shown(ran)}\` changes tracked files (${list(statusPaths(changed.stdout))})`, undefined);
    };
    const changedByHead = await headChanged(command, "the head run");
    if (changedByHead !== undefined) return changedByHead;

    // The changed tests by themselves: a command that is not installed or wrong fails here, so its failure without the change is no proof.
    if (files !== undefined) {
      const own = await runOnce(files.argv, waited);
      if (interrupted !== undefined) return await finishInterrupted(interrupted);
      if (own.run.timedOut) {
        const calm = `${shown(files.command)} timed out at the head after ${timeoutMs / 60_000} min, though every test passed there. Nothing was reverted; see whether a changed test hangs when it runs without the others.`;
        return await couldNotProve(own.busy !== undefined ? whileBusy(files.command, "at the head", own.busy) : calm, own.run.output);
      }
      runs.filesAtHead = own.rec;
      const changedByFiles = await headChanged(files.command, "the changed tests ran at the head");
      if (changedByFiles !== undefined) return changedByFiles;
      if (own.run.code !== 0) say("The changed tests do not pass by themselves at the head; running every test without the change.");
    }

    // The runs at the head may have made ignored files where the revert writes: check again, as nothing is changed yet.
    const leftByHead = await precheck(top, classes.reverted, headFiles, headDirs);
    if (leftByHead !== undefined) {
      await unlink(journalFile).catch(() => undefined);
      throw new Error(`${leftByHead}, left by the head run; nothing was changed. Have the test command write it elsewhere, or move it out of the way, and run klyro prove again`);
    }

    // The revert.
    const reverted = await revertFiles(git, top, mergeBase, classes.reverted);
    if (reverted !== undefined) {
      const restored = await restoreFiles(git, top, head, record.reverted);
      if (restored.problem !== undefined) {
        say(`The revert failed (${reverted}) and the worktree could not be restored: ${restored.problem}. The journal ${journalFile} is kept; run \`klyro prove --restore\`.`);
        return { code: 1 };
      }
      await unlink(journalFile).catch(() => undefined);
      throw new Error(`the revert failed, and the worktree is restored: ${reverted}`);
    }
    if (interrupted !== undefined) return await finishInterrupted(interrupted);

    // The runs without the change: the changed tests, then every test unless those gave the answer.
    let ran: readonly string[] = command;
    let second: Awaited<ReturnType<typeof runOnce>> | undefined;
    if (files !== undefined && runs.filesAtHead?.code === 0) {
      ran = files.command;
      second = await runOnce(files.argv, waited);
      if (interrupted !== undefined) return await finishInterrupted(interrupted);
      runs.filesReverted = second.rec;
    }
    if (second === undefined || (second.run.code === 0 && !second.run.timedOut)) {
      ran = command;
      second = await runOnce(command, waited);
      if (interrupted !== undefined) return await finishInterrupted(interrupted);
      runs.reverted = second.rec;
    }

    const restored = await restoreFiles(git, top, head, record.reverted);
    if (restored.problem !== undefined) {
      say(`The worktree could not be restored after the runs: ${restored.problem}. The journal ${journalFile} is kept; move what is in the way and run \`klyro prove --restore\`.`);
      return { code: 1 };
    }
    await unlink(journalFile).catch(() => undefined);
    const after = await git(["status", "--porcelain", "-z", "--untracked-files=no", "--ignore-submodules=dirty"]);
    if (after.code !== 0) throw new Error(`git status failed after the restore, so it cannot be checked; run git status yourself: ${safeText(after.stderr.trim())}`);
    if (after.stdout !== "") {
      say(`The restore left files that differ from the head: ${list(statusPaths(after.stdout))}.`);
      return { code: 1 };
    }
    const untracked = await git(["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=dirty"]);
    if (untracked.code !== 0) throw new Error(`git status failed after the restore: ${safeText(untracked.stderr.trim())}`);
    const made = statusPaths(untracked.stdout);
    if (made.length > 0) say(`The test command left untracked files, kept in place: ${list(made)}.`);

    // Never run again: the stopped run can have left files half written.
    if (second.busy !== undefined) return await couldNotProve(whileBusy(ran, "without the change", second.busy), second.run.output);
    const outcome = outcomeOf(runs);
    if (outcome === "proved") {
      const n = record.reverted.length;
      const reason = `\`${shown(ran)}\` passes at the head and fails without the change (${n} file${n === 1 ? "" : "s"} reverted)${second.run.timedOut ? " (timed out without the change)" : ""}`;
      return await write({ ...record, outcome, reason, runs }, 0, `Proved: ${reason}`);
    }
    const reason = `\`${shown(command)}\` passes without the change: no test fails when the PR's non-test files are reverted`;
    const end = await write({ ...record, outcome, reason, runs }, 1, `Not proved: ${reason}`);
    printTail(say, second.run.output);
    return end;
  } finally {
    await turn?.release();
    unsubscribe();
  }
}

/** What changed in the worktree since `prove` checked it at `head`, or undefined. With `no`, untracked files are left out. */
async function changedWhileWaiting(git: Git, head: string, untracked: "normal" | "no"): Promise<string | undefined> {
  const now = await git(["rev-parse", "--verify", "HEAD^{commit}"]);
  if (now.code !== 0) return `HEAD stopped resolving (${safeText(now.stderr.trim())})`;
  if (now.stdout.trim() !== head) return `HEAD moved from ${head.slice(0, 7)} to ${now.stdout.trim().slice(0, 7)}`;
  const status = await git(["status", "--porcelain", "-z", `--untracked-files=${untracked}`, "--ignore-submodules=dirty"]);
  if (status.code !== 0) return `git status started to fail (${safeText(status.stderr.trim())})`;
  return status.stdout === "" ? undefined : `the worktree changed (${list(statusPaths(status.stdout))})`;
}

function alive(kill: Kill, pid: number): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function printTail(say: (line: string) => void, output: string): void {
  const lines = output.replace(/\n$/, "").split("\n").slice(-TAIL_LINES);
  if (lines.length === 1 && lines[0] === "") return;
  say("Last lines of its output:");
  for (const line of lines) say(`  ${safeText(line)}`);
}

/** Every folder a repo path is inside, nearest last: `a/b/c` gives `a`, `a/b`. */
function ancestors(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

const exists = (path: string) => lstat(path).then((s) => s, () => undefined);

/** Every entry under a folder on disk, as repo paths. */
async function walk(top: string, path: string): Promise<{ path: string; dir: boolean }[]> {
  const entries = await readdir(join(top, path), { withFileTypes: true, recursive: true });
  return entries.map((e) => ({ path: relative(top, join(e.parentPath, e.name)).split(sep).join("/"), dir: e.isDirectory() }));
}

/**
 * Why the revert must not start, or undefined: something on disk at a path
 * the revert writes or deletes, or at a folder it goes through, that HEAD does
 * not track; or something HEAD does not track inside a folder that the revert
 * or the restore must turn into a file.
 */
async function precheck(top: string, reverted: readonly ChangedFile[], headFiles: ReadonlySet<string>, headDirs: ReadonlySet<string>): Promise<string | undefined> {
  const tracked = (path: string, dir: boolean) => (dir ? headDirs.has(path) : headFiles.has(path));
  for (const file of reverted) {
    for (const path of [file.path, ...ancestors(file.path)]) {
      const info = await exists(join(top, path));
      if (info !== undefined && !tracked(path, info.isDirectory())) return `${safeText(path)} is on disk but not tracked at HEAD, and the revert would overwrite or delete it`;
    }
  }
  for (const file of reverted) {
    const info = await exists(join(top, file.path));
    if (info === undefined || !info.isDirectory()) continue;
    const stray = (await walk(top, file.path)).find((e) => !tracked(e.path, e.dir));
    if (stray !== undefined) return `${safeText(stray.path)} is not tracked at HEAD and is inside ${safeText(file.path)}, a folder the revert or the restore must replace with a file`;
  }
  return undefined;
}

/**
 * Unlinks the files at these paths (a folder is never removed with its
 * contents) and then each folder this left empty, up to the worktree's top.
 * No folder on the way may be a link, so nothing outside the worktree is touched.
 */
async function deleteFiles(top: string, paths: readonly string[]): Promise<void> {
  for (const path of paths) {
    const full = join(top, path);
    for (const dir of ancestors(path)) {
      const info = await exists(join(top, dir));
      if (info?.isSymbolicLink() === true) throw new Error(`${safeText(dir)} is a link, so ${safeText(path)} is not removed`);
    }
    const info = await exists(full);
    if (info === undefined || info.isDirectory()) continue;
    await unlink(full);
  }
  for (const path of paths) {
    for (const dir of ancestors(path).reverse()) {
      const removed = await rmdir(join(top, dir)).then(() => true, () => false);
      if (!removed) break;
    }
  }
}

/** `git restore --worktree` from a commit, paths given on stdin so none is read as an option or a pattern. */
async function restoreFrom(git: Git, source: string, paths: readonly string[]): Promise<string | undefined> {
  if (paths.length === 0) return undefined;
  const result = await git(["--literal-pathspecs", "restore", `--source=${source}`, "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], `${paths.join("\0")}\0`);
  return result.code === 0 ? undefined : result.stderr.trim() || `git restore exited ${result.code}`;
}

/** Puts the reverted paths back to the merge base. Returns why it failed, or undefined. */
async function revertFiles(git: Git, top: string, mergeBase: string, reverted: readonly ChangedFile[]): Promise<string | undefined> {
  try {
    await deleteFiles(top, reverted.filter((f) => f.status === "A").map((f) => f.path));
    return await restoreFrom(git, mergeBase, reverted.filter((f) => f.status !== "A").map((f) => f.path));
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * Puts these paths back to `head`: deletes those `head` does not have, then
 * restores the rest from it. The index is never touched. On failure it names
 * the paths, and what is in the way that `head` does not track.
 */
export async function restoreFiles(git: Git, top: string, head: string, paths: readonly string[]): Promise<{ problem?: string }> {
  try {
    if (paths.length === 0) return {};
    const tree = await git(["ls-tree", "-r", "-z", "--name-only", "--full-tree", head]);
    if (tree.code !== 0) return { problem: `${head.slice(0, 7)} cannot be read: ${safeText(tree.stderr.trim())}` };
    const atHead = new Set(splitZ(tree.stdout));
    const present = paths.filter((p) => atHead.has(p));
    await deleteFiles(top, paths.filter((p) => !atHead.has(p)));
    const blocked: string[] = [];
    for (const path of present) {
      const info = await exists(join(top, path));
      if (info?.isDirectory() === true) blocked.push(...(await walk(top, path)).filter((e) => !e.dir).map((e) => e.path));
    }
    if (blocked.length > 0) return { problem: `untracked files are in the way of ${list(present.filter((p) => blocked.some((b) => b.startsWith(`${p}/`))))}: ${list(blocked)}` };
    const failed = await restoreFrom(git, head, present);
    return failed === undefined ? {} : { problem: `${safeText(failed)} (paths: ${list(present)})` };
  } catch (error) {
    return { problem: safeText((error as Error).message) };
  }
}
