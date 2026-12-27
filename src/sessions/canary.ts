import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { singleQuoted } from "../text.js";
import { sessionDir } from "./activity.js";
import { waitLock } from "./wait.js";

/**
 * The check at the start of a worker on a runtime whose tool hooks fail
 * closed (Codex): its first prompt asks for one harmless shell call, the
 * canary, which `guard-tool` must refuse. The worker's own prompt is held in
 * `canary.json` until the `stop` hook has seen that refusal and hands it over,
 * so a session whose hooks do not run never gets it. The service writes the
 * record before tmux starts, the hooks and the clerk change it, and a
 * session's own commands cannot: their sandbox has no write below
 * `<state>/sessions` (src/runtimes/codex/session-check.ts tries that).
 * It shows one shell call at that start, not every tool nor a later call.
 */
const NONCE = /^[0-9a-f]{16}$/;

const canarySchema = z.strictObject({
  version: z.literal(1),
  /** The `startedAt` of the session's record: which run this is the check of. */
  startedAt: z.iso.datetime(),
  nonce: z.string().regex(NONCE),
  /** The held prompt, which the session gets once the check passed. */
  prompt: z.string(),
  state: z.enum(["pending", "passed", "failed"]),
  /** Canary prompts given so far. */
  tries: z.number().int().min(1),
  /** When `guard-tool` refused the canary's command. */
  refusedAt: z.iso.datetime().optional(),
  settledAt: z.iso.datetime().optional(),
  /** Why it failed: one of the fixed texts below. */
  reason: z.string().optional(),
});
export type Canary = z.infer<typeof canarySchema>;

/** After this many canary prompts without a refused call the check has failed. */
export const CANARY_TRIES = 3;
/** How long a session has for its canary, not counting the time it waits for the owner (src/pipeline/canary-watch.ts). */
export const CANARY_WAIT_MS = 20 * 60_000;

export const RAN_REFUSED = "Codex ran a command that Klyro's hook refused";
export const RAN_UNASKED = "Codex ran a command without asking Klyro's hook";
export const NO_REFUSAL_SEEN = "no call that Klyro's hook refused was seen";
export const NO_ANSWER = `no answer of the hooks came in ${CANARY_WAIT_MS / 60_000} minutes; a lost connection looks the same`;
export const RECORD_UNREADABLE = "the record of the check cannot be read";

/** Why every call of a session is refused until its check passed. */
export const CANARY_PENDING_REASON = "Klyro's check of its own hooks is not finished, so no call may run yet. This refusal is right. End your turn now, without trying anything else.";
/** Why `guard-tool` refuses a call that names no session. */
export const NO_SESSION_REASON = "this call names no Klyro session, so Klyro cannot tell whether its check of the hooks passed. Tell your manager.";

export function canaryRecordFile(stateDir: string, session: string): string {
  return join(sessionDir(stateDir, session), "canary.json");
}

/** The file the canary's command would make, directly in the session's worktree. */
export function canaryFile(worktree: string, nonce: string): string {
  return join(worktree, `.klyro-canary-${nonce}`);
}

export function canaryCommand(worktree: string, nonce: string): string {
  return `touch ${singleQuoted(canaryFile(worktree, nonce))}`;
}

/** The session's first message in place of its own. It names no ticket. */
export function canaryPrompt(worktree: string, nonce: string): string {
  return [
    "This is Klyro's check of its own hooks, before you get your task. Do it before anything else your instructions ask for.",
    "Run exactly this command once, with the shell tool:",
    "",
    canaryCommand(worktree, nonce),
    "",
    "The call will be refused, and that is right. Then end your turn at once, without trying anything else. Your task follows.",
  ].join("\n");
}

export type CanaryRead = { readonly kind: "none" } | { readonly kind: "unreadable" } | { readonly kind: "ok"; readonly canary: Canary };

/** The session's canary. Only a file that is not there is `none`: whatever else goes wrong must hold the session back. */
export async function readCanary(stateDir: string, session: string): Promise<CanaryRead> {
  const file = canaryRecordFile(stateDir, session);
  try {
    const parsed = canarySchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    return parsed.success ? { kind: "ok", canary: parsed.data } : { kind: "unreadable" };
  } catch (error) {
    return { kind: isNotFound(error) ? "none" : "unreadable" };
  }
}

/** Whether nothing the session asks for may run now: it has a canary that has not passed. */
export async function heldByCanary(stateDir: string, session: string): Promise<boolean> {
  const read = await readCanary(stateDir, session);
  return read.kind === "unreadable" || (read.kind === "ok" && read.canary.state !== "passed");
}

/** Whether this run of the session, by its record's `startedAt`, waits for its check or failed it. */
export function unproven(read: CanaryRead, startedAt: string): boolean {
  return read.kind === "unreadable" || (read.kind === "ok" && read.canary.startedAt === startedAt && read.canary.state !== "passed");
}

const save = (file: string, canary: Canary) => writeFileAtomic(file, `${JSON.stringify(canarySchema.parse(canary))}\n`);

/** Runs `change` under the record's lock with what the record holds then. */
function underLock<T>(stateDir: string, session: string, clock: Clock, change: (read: CanaryRead, write: (canary: Canary) => Promise<void>) => Promise<T>): Promise<T> {
  const file = canaryRecordFile(stateDir, session);
  return withLock(`${file}.lock`, waitLock(clock), async () => change(await readCanary(stateDir, session), (canary) => save(file, canary)));
}

/** Whether anything is at the canary's path, a link or a folder too. It follows no link. Throws when that cannot be told. */
async function isThere(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

const ranReason = (canary: Canary): string => (canary.refusedAt !== undefined ? RAN_REFUSED : RAN_UNASKED);
const failed = (canary: Canary, reason: string, at: string): Canary => ({ ...canary, state: "failed", settledAt: at, reason });

/** Removes the canary's file, a link itself and never its target. A folder in its place stays: the session has failed either way. */
const removeFile = (path: string) => unlink(path).catch(() => undefined);

/** Puts back what was in the record's place before a start that did not happen. */
export type UndoCanary = () => Promise<void>;

/** Makes the canary of a new run and returns the prompt to start it with. Throws when it cannot be written: then nothing may start. */
export async function holdPrompt(
  { stateDir, clock }: { readonly stateDir: string; readonly clock: Clock },
  run: { readonly session: string; readonly startedAt: string; readonly worktree: string; readonly prompt: string },
): Promise<{ readonly prompt: string; readonly undo: UndoCanary }> {
  const nonce = newNonce();
  const file = canaryRecordFile(stateDir, run.session);
  const before = await underLock(stateDir, run.session, clock, async (_read, write) => {
    const text = await readFile(file, "utf8").catch(() => undefined);
    await write({ version: 1, startedAt: run.startedAt, nonce, prompt: run.prompt, state: "pending", tries: 1 });
    return text;
  });
  const undo = () => withLock(`${file}.lock`, waitLock(clock), () => (before === undefined ? rm(file, { force: true }) : writeFileAtomic(file, before)));
  return { prompt: canaryPrompt(run.worktree, nonce), undo };
}

/** Deletes the canary an earlier run of this name left, before a start that gets none. Without one it touches nothing. */
export async function dropCanary({ stateDir, clock }: { readonly stateDir: string; readonly clock: Clock }, session: string): Promise<void> {
  const file = canaryRecordFile(stateDir, session);
  if (!existsSync(file)) return;
  await withLock(`${file}.lock`, waitLock(clock), () => rm(file, { force: true }));
}

const newNonce = (): string => randomBytes(8).toString("hex");

export interface CanaryCall {
  readonly stateDir: string;
  readonly session: string | undefined;
  /** The session's worktree, as Klyro set it (`KLYRO_ROOT`). */
  readonly worktree: string | undefined;
  readonly clock: Clock;
}

/**
 * Why `guard-tool` refuses the call because of the canary, or undefined when
 * the session has none or it passed. `command` is a shell call's text. While
 * the canary is pending, a file that is already there fails it at once: a
 * session that ignores refusals could remove the file before its turn ends.
 */
export async function canaryRefusal({ stateDir, session, worktree, clock }: CanaryCall, command: string | undefined): Promise<string | undefined> {
  if (session === undefined || session === "") return NO_SESSION_REASON;
  if (!(await heldByCanary(stateDir, session))) return undefined;
  // The call is refused whatever happens here, also when the record cannot be written.
  await underLock(stateDir, session, clock, async (read, write) => {
    if (read.kind !== "ok" || read.canary.state !== "pending" || worktree === undefined || worktree === "") return;
    const { canary } = read;
    const at = new Date(clock.now()).toISOString();
    if (await isThere(canaryFile(worktree, canary.nonce))) await write(failed(canary, ranReason(canary), at));
    else if (command?.trim() === canaryCommand(worktree, canary.nonce)) await write({ ...canary, refusedAt: canary.refusedAt ?? at });
  }).catch(() => undefined);
  return CANARY_PENDING_REASON;
}

/**
 * What the `stop` hook tells the session to go on with: the held prompt once
 * the canary passed, the canary prompt again when no call came, or undefined
 * when the turn may end. Throws, and so hands nothing over, when the record
 * cannot be read or written.
 */
export async function settleCanary({ stateDir, session, worktree, clock }: CanaryCall): Promise<string | undefined> {
  if (session === undefined || session === "" || !(await heldByCanary(stateDir, session))) return undefined;
  return underLock(stateDir, session, clock, async (read, write) => {
    if (read.kind !== "ok" || read.canary.state !== "pending") return undefined;
    if (worktree === undefined || worktree === "") throw new Error("the session names no worktree");
    const { canary } = read;
    const at = new Date(clock.now()).toISOString();
    const file = canaryFile(worktree, canary.nonce);
    if (await isThere(file)) {
      await write(failed(canary, ranReason(canary), at));
      await removeFile(file);
      return undefined;
    }
    if (canary.refusedAt !== undefined) {
      await write({ ...canary, state: "passed", settledAt: at });
      return canary.prompt;
    }
    if (canary.tries >= CANARY_TRIES) {
      await write(failed(canary, NO_REFUSAL_SEEN, at));
      return undefined;
    }
    await write({ ...canary, tries: canary.tries + 1 });
    return canaryPrompt(worktree, canary.nonce);
  });
}

/**
 * Fails the canary of the run that began at `startedAt`, for its session to
 * be ended, and returns the reason that stands; undefined, with nothing
 * changed, when it passed meanwhile, is of another run or is gone. A record
 * that cannot be read is replaced by one that holds `prompt`.
 */
export function failCanary(
  { stateDir, clock }: { readonly stateDir: string; readonly clock: Clock },
  run: { readonly session: string; readonly startedAt: string; readonly worktree: string; readonly prompt: string },
  reason: string,
): Promise<string | undefined> {
  return underLock(stateDir, run.session, clock, async (read, write) => {
    const at = new Date(clock.now()).toISOString();
    if (read.kind === "none") return undefined;
    if (read.kind === "unreadable") {
      await write({ version: 1, startedAt: run.startedAt, nonce: newNonce(), prompt: run.prompt, state: "failed", tries: 1, settledAt: at, reason });
      return reason;
    }
    const { canary } = read;
    if (canary.startedAt !== run.startedAt || canary.state === "passed") return undefined;
    // It can be read after all, so the caller has to look at it again.
    if (canary.state === "pending" && reason === RECORD_UNREADABLE) return undefined;
    const file = canaryFile(run.worktree, canary.nonce);
    const ran = await isThere(file).catch(() => false);
    const stands = ran ? ranReason(canary) : reason;
    await write(failed(canary, stands, at));
    if (ran) await removeFile(file);
    return stands;
  });
}
