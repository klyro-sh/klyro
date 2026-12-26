import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { type Clock, systemClock } from "../clock.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { type LockOptions, withLock } from "../lock.js";
import { sessionDir } from "./activity.js";

/**
 * What a worker waits on when it ends its turn, as `klyro worker waiting`
 * records it: its PR's checks, its review, a compaction, another ticket, or an
 * owner decision. Klyro then
 * types one fixed line into the session when that thing happens (the clerk for
 * ci, review, ticket and decision, `klyro session resume-wait` for compact). Hooks keep the file:
 * the Stop hook marks the turn end that it covers, and a typed prompt other
 * than `/compact` deletes it, so a wait is answered once.
 */
export const WAIT_KINDS = ["ci", "review", "compact", "ticket", "decision"] as const;
export type WaitKind = (typeof WAIT_KINDS)[number];

const waitSchema = z.strictObject({
  version: z.literal(1),
  on: z.enum(WAIT_KINDS),
  /** When the worker recorded it, epoch milliseconds. */
  at: z.number(),
  /** For ci and review: the worktree's commit when it was recorded. */
  head: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  /** For ticket: the ticket whose end it waits for, as `owner/repo#n`. */
  ticket: z.string().min(1).max(200).optional(),
  /** For decision: the id of the decision whose answer it waits for; never its question or answer. */
  decision: z.string().min(1).max(120).optional(),
  /** The first turn end after it was recorded. */
  stoppedAt: z.number().optional(),
  /** A `/compact` prompt began the turn the next Stop ends; that Stop keeps the wait. */
  compactPrompt: z.boolean().optional(),
  /** For compact: when SessionStart with source compact ran. */
  compactedAt: z.number().optional(),
  /** When Klyro sent the carry-on line; it is sent once. */
  sentAt: z.number().optional(),
}).refine((wait) => (wait.on === "ticket") === (wait.ticket !== undefined), "only a ticket wait names a ticket, and always does")
  .refine((wait) => (wait.on === "decision") === (wait.decision !== undefined), "only a decision wait names a decision, and always does");
export type Wait = z.infer<typeof waitSchema>;

/** How long a hook or the clerk waits for another holder of the lock: short, since the prompt hook runs on every prompt. */
export const WAIT_LOCK_MS = 2_000;

/** The lock options for `wait.json.lock`, on the caller's clock. */
export function waitLock(clock: Clock = systemClock): LockOptions {
  return { clock, waitMs: WAIT_LOCK_MS, retryMs: 20 };
}

export function waitFile(stateDir: string, session: string): string {
  return join(sessionDir(stateDir, session), "wait.json");
}

type Read = { readonly kind: "missing" } | { readonly kind: "invalid" } | { readonly kind: "ok"; readonly wait: Wait };

async function readRaw(file: string): Promise<Read> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return { kind: "missing" };
    throw error;
  }
  try {
    const parsed = waitSchema.safeParse(JSON.parse(text));
    return parsed.success ? { kind: "ok", wait: parsed.data } : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

/** The session's wait; a missing or invalid file reads as no wait. */
export async function readWait(stateDir: string, session: string): Promise<Wait | undefined> {
  const read = await readRaw(waitFile(stateDir, session));
  return read.kind === "ok" ? read.wait : undefined;
}

/**
 * Changes the session's wait under its lock: `change` gets the wait and
 * returns the new one, `null` to delete the file, or undefined to leave it.
 * An invalid file is never passed on and is left as it is. Returns the wait
 * as it stands after the change.
 */
export async function updateWait(stateDir: string, session: string, change: (wait: Wait) => Wait | null | undefined, lock: LockOptions = waitLock()): Promise<Wait | undefined> {
  const file = waitFile(stateDir, session);
  return withLock(`${file}.lock`, lock, async () => {
    const read = await readRaw(file);
    if (read.kind !== "ok") return undefined;
    const next = change(read.wait);
    if (next === undefined) return read.wait;
    if (next === null) {
      await rm(file, { force: true });
      return undefined;
    }
    await writeFileAtomic(file, `${JSON.stringify(waitSchema.parse(next))}\n`);
    return next;
  });
}

/** Records a new wait, replacing any earlier one. */
export async function recordWait(stateDir: string, session: string, wait: { on: WaitKind; at: number; head?: string; ticket?: string; decision?: string }, lock: LockOptions = waitLock()): Promise<Wait> {
  const file = waitFile(stateDir, session);
  const record = waitSchema.parse({ version: 1, ...wait });
  await withLock(`${file}.lock`, lock, () => writeFileAtomic(file, `${JSON.stringify(record)}\n`));
  return record;
}

/** Deletes the session's wait, valid or not. */
export async function deleteWait(stateDir: string, session: string, lock: LockOptions = waitLock()): Promise<void> {
  const file = waitFile(stateDir, session);
  await withLock(`${file}.lock`, lock, () => rm(file, { force: true }));
}

/**
 * The Stop hook's rule. A wait covers the first turn end after it is
 * recorded: it gets `stoppedAt`. A ci, review, ticket or decision wait already stopped is from
 * an earlier turn and is deleted, unless a `/compact` prompt began this turn.
 * A stopped compact wait stays until its line is sent, since a compaction may
 * run hooks of its own.
 */
export function onStop(wait: Wait, now: number): Wait | null | undefined {
  if (wait.stoppedAt === undefined) return { ...wait, stoppedAt: now };
  if (wait.on === "compact") return wait.sentAt === undefined ? undefined : null;
  if (wait.compactPrompt === true) {
    const { compactPrompt: _, ...rest } = wait;
    return rest;
  }
  return null;
}

/** Whether a typed prompt is `/compact`, which keeps a wait. */
export function isCompactPrompt(prompt: string): boolean {
  return prompt.trim() === "/compact";
}

/** The line `resume-wait` types once the compaction is done. */
export const COMPACT_DONE_LINE = "Klyro: the compaction is done. Carry on with your ticket's next step.";

/** The line the clerk types once a ci wait's checks finished. */
export function checksDoneLine(pr: string): string {
  return `Klyro: the checks on ${pr} finished. Carry on with your ticket's next step.`;
}

/** The line the clerk types once a review wait's PR has a new review asking for changes. */
export function reviewLine(pr: string): string {
  return `Klyro: ${pr} has a review that asks for changes. Carry on with your ticket's next step.`;
}

/** The line the clerk types once the ticket a ticket wait names is done or closed. */
export function ticketDoneLine(ticket: string): string {
  return `Klyro: ${ticket}, which you waited for, is done or closed. Carry on with your ticket's next step.`;
}

/** The line the clerk types once the decision a decision wait names is no longer open. It never holds the answer: the manager checks and passes that on. */
export function decisionOverLine(id: string): string {
  return `Klyro: the decision ${id}, which you waited for, is answered or withdrawn. If your manager has not told you what follows, ask with \`klyro worker ask\`; then carry on with your ticket's next step.`;
}

/** What a ticket wait still waits for, or undefined for any other wait. It counts from when it is recorded, so two workers never wait on each other. */
export function waitedTicket(wait: Wait | undefined): string | undefined {
  return wait?.on === "ticket" && wait.sentAt === undefined ? wait.ticket : undefined;
}

/** What a wait is on, as the worker reads it: the ticket, the decision, or the kind of wait. */
export function waitTarget(wait: Wait): string {
  if (wait.ticket !== undefined) return wait.ticket;
  return wait.decision !== undefined ? `decision ${wait.decision}` : wait.on;
}

/** The nudge the clerk types into a worker idle with no recorded wait. */
export function nudgeLine(minutes: number, ticket: string, status: string): string {
  return (
    `Klyro: you have been idle for ${minutes} minutes while ${ticket} is ${status}. Carry on with your ticket's next step. ` +
    "If you wait on something, record it with `klyro worker waiting ci|review|compact|ticket <ref>|decision <id>` before you end your turn; if you are stuck, ask with `klyro worker ask`."
  );
}

/**
 * Whether a compact wait still owes its compaction-done line: it covers a
 * turn end and nothing sent it yet. The session-start hook and
 * `klyro session resume-wait` both decide by this one rule.
 */
export function compactWaitPending(wait: Wait | undefined): wait is Wait & { stoppedAt: number } {
  return wait !== undefined && wait.on === "compact" && wait.stoppedAt !== undefined && wait.sentAt === undefined;
}

/**
 * Sends a wait's one line: claims `sentAt` under the lock while `isDue` still
 * holds for the wait recorded at `at`, then runs `send`. A failed send clears
 * that `sentAt` again and rethrows, so a later run or call tries again.
 * Returns false, sending nothing, when the wait is no longer due.
 */
export async function sendOnce(stateDir: string, session: string, at: number, now: number, isDue: (wait: Wait) => boolean, send: () => Promise<unknown>, lock: LockOptions = waitLock()): Promise<boolean> {
  let claimed = false;
  await updateWait(stateDir, session, (current) => {
    if (current.at !== at || current.sentAt !== undefined || !isDue(current)) return undefined;
    claimed = true;
    return { ...current, sentAt: now };
  }, lock);
  if (!claimed) return false;
  try {
    await send();
  } catch (error) {
    await updateWait(stateDir, session, (current) => {
      if (current.at !== at || current.sentAt !== now) return undefined;
      const { sentAt: _, ...rest } = current;
      return rest;
    }, lock).catch(() => undefined);
    throw error;
  }
  return true;
}
