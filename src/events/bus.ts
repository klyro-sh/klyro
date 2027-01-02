import { watch } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { formatTicketRef, type TicketRef, ticketPathSegments } from "../refs.js";

/** What happened. Managers read these and decide what to do next. */
export const EVENT_TYPES = [
  "claimed",
  "claim-failed",
  "pr-opened",
  "ci-failed",
  "changes-requested",
  "conflicts",
  "merge-needs-approval",
  "merge-blocked",
  "merge-failed",
  "merged",
  "pr-closed",
  "worker-gone",
  "ready-low",
  /** A ticket marked urgent is new and has no brief yet; once until it is briefed or loses the mark. */
  "urgent-ticket",
  /** A ticket that is new, with no brief, blocks an open ticket of a running track; once until it is briefed or nothing waits on it. */
  "blocker-unbriefed",
  /** The last open blocker of a held ticket closed; once each time it waited. */
  "held-unblocked",
  "decision-answered",
  /** The runner skipped a ready ticket whose brief is not reviewed as it stands; once per ticket and brief text. */
  "brief-not-reviewed",
  /** The runner held a ready ticket that changes the same files as a ticket in flight; once per pair. */
  "overlap",
  /** The approved section of a ready ticket that Klyro published changed, or its draft cannot be read: held, or the owner's own edit, which counts as approved; once per ticket and change. */
  "section-changed",
  /** A worker asked its manager with `klyro worker ask`. */
  "worker-question",
  /** A worker asked the owner for a secret with `klyro worker need-secret`; the manager checks the need. Once per request. */
  "secret-requested",
  /** A worker waits on a permission prompt or a question in its own screen. */
  "worker-waiting",
  /** A worker ended its turn while its ticket is still working with no ready PR. */
  "worker-idle",
  /** A worker wrote nothing to its transcript for a while, with no turn end recorded: maybe hung. */
  "worker-quiet",
  /** A worker's turn ended on an API error and no automatic retry is coming; once per run of failures. */
  "worker-stalled",
  /** A green PR in review, past its gates, has had no approval on its head for 20 minutes while its worker is not working; once per head. */
  "review-stuck",
  /** The AI review still holds, on a new head, a finding the owner answered with "fix": the answer stands and they are not asked again; once per decision and head. */
  "finding-stands",
  /** The AI review keeps a finding the worker was told to fix on two earlier heads, once per finding and head; or a question the manager asked about one was taken back, once per question. */
  "finding-kept",
  /** A ready, green PR lacks a success klyro/security, klyro/review or klyro/proof status on its head (the quality gate). */
  "quality-gate-missing",
  /** On a track with scenarioBeforeMerge on: a ready, green PR whose brief's scenario has not passed on its head, or whose brief the clerk cannot trust or read. */
  "scenario-missing",
  /** The janitor kept a worktree with uncommitted or unpushed work that nothing touched for days. */
  "worktree-kept",
  /** A `ships: none` ticket in review reported its result, and the clerk asked the owner to accept it in the inbox; once per question. */
  "result-needs-acceptance",
  /** The owner, or the clerk under `gates.acceptResults`, accepted a `ships: none` ticket's result, and the clerk closed it and moved it to done. */
  "result-accepted",
  /** A `ships: none` ticket in review cannot be asked about: no result from the owner's login, a brief someone else edited, or a linked PR. */
  "result-blocked",
  /** `klyro ticket close` closed a ticket whose problem was already gone; the Shipped view shows it to the owner. */
  "ticket-closed",
  /** The clerk trusted a worker folder under the owner's standing approval for its repository; nothing to do. */
  "repo-trust-used",
  /** A gate the owner loosened (`autoMerge` on, `requireSignature` off, `gates.acceptResults` at `auto`, `gates.messagePeople` or `gates.breakingChanges` at `decide`, a repository in `gates.folderTrust`) let a merge, an answer, a `ships: none` result, a manager's own decision or a worker's folder-trust prompt go ahead without asking; nothing to do. */
  "gate-skipped",
  /** The egress proxy stopped a request of a worker that held a secret's placeholder where it may not stand; at most five per entry of its record. */
  "secret-misuse",
  /** The owner added a secret that a worker asked for, and Klyro could not restart the worker with it; once per failed restart. */
  "secret-restart-failed",
  /** The stall watchdog found a worker idle on a review that asks for changes, or with a line typed and not sent; once per cause and head. */
  "stall",
  /** A draft was published as this track; once per draft. */
  "track-published",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

const eventSchema = z.strictObject({
  /** Counts up from 1 within one track's log; never reused, even after trimming. */
  id: z.int().min(1),
  at: z.iso.datetime(),
  type: z.enum(EVENT_TYPES),
  track: z.string(),
  ticket: z.string().optional(),
  pr: z.string().optional(),
  /** The session the event is about, for the worker-* events. */
  session: z.string().optional(),
  detail: z.string(),
});

export type NewEvent = Omit<z.infer<typeof eventSchema>, "id" | "at" | "track">;

/**
 * An event as read back. A manager's `klyro events wait` can run for hours, so
 * an updated Klyro may write a type or a field this process does not know. Such
 * an event is read like any other: skipped, it would look trimmed to its
 * reader, and `append` would give its id away again.
 */
const readSchema = z.looseObject({ ...eventSchema.shape, type: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/) });

/**
 * `type` is one of `EVENT_TYPES`, or one a newer Klyro wrote. An event read back also keeps the fields this process
 * does not know, which this type does not show: pass on the event itself, never a copy made field by field.
 */
export type KlyroEvent = Omit<z.infer<typeof eventSchema>, "type"> & { readonly type: string };

/** Kept per track; past MAX_EVENTS the oldest are dropped down to KEEP_EVENTS. */
const MAX_EVENTS = 2000;
const KEEP_EVENTS = 1000;

/** Waits until `dir` may have changed, or `ms` passed. Tests replace it. */
export type ChangeWaiter = (dir: string, ms: number) => Promise<void>;

/** fs.watch on the events folder, with a timeout so a missed notice costs at most `ms`. */
export const watchForChange: ChangeWaiter = (dir, ms) =>
  new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      watcher?.close();
      resolve();
    };
    const timer = setTimeout(finish, ms);
    let watcher: ReturnType<typeof watch> | undefined;
    try {
      watcher = watch(dir, finish);
      watcher.on("error", finish);
    } catch {
      // No watcher: the timeout alone wakes us.
    }
  });

export interface EventBusOptions {
  readonly dir: string;
  readonly clock: Clock;
  readonly waitForChange?: ChangeWaiter;
}

/**
 * One append-only JSON-lines log per track under `<state>/events`. The clerk
 * and the runner append; a manager blocks in `wait` until something new
 * arrives, which costs no model calls while nothing happens.
 */
export class EventBus {
  constructor(private readonly options: EventBusOptions) {}

  async append(track: TicketRef, events: readonly NewEvent[]): Promise<KlyroEvent[]> {
    if (events.length === 0) return [];
    await ensurePrivateDir(this.options.dir);
    const file = this.fileFor(track);
    return withLock(`${file}.lock`, { clock: this.options.clock, waitMs: 60_000, retryMs: 100 }, async () => {
      const existing = await this.readFile(file);
      let next = (existing.at(-1)?.id ?? 0) + 1;
      const at = new Date(this.options.clock.now()).toISOString();
      const added = events.map((event) => eventSchema.parse({ ...event, id: next++, at, track: formatTicketRef(track) }));
      const all = [...existing, ...added];
      if (all.length > MAX_EVENTS) {
        await writeFileAtomic(file, lines(all.slice(-KEEP_EVENTS)));
      } else {
        await appendFile(file, lines(added), { mode: 0o600 });
      }
      return added;
    });
  }

  /** Events with an id above `after`, oldest first. */
  async read(track: TicketRef, after = 0): Promise<KlyroEvent[]> {
    return (await this.readFile(this.fileFor(track))).filter((event) => event.id > after);
  }

  /**
   * Returns the events after `after`, waiting up to `timeoutMs` for the first
   * one. An empty list means the wait timed out.
   */
  async wait(track: TicketRef, after: number, timeoutMs: number): Promise<KlyroEvent[]> {
    await ensurePrivateDir(this.options.dir);
    const waitForChange = this.options.waitForChange ?? watchForChange;
    const deadline = this.options.clock.now() + timeoutMs;
    for (;;) {
      const found = await this.read(track, after);
      if (found.length > 0) return found;
      const left = deadline - this.options.clock.now();
      if (left <= 0) return [];
      // Woken early by any change in the folder; the re-read decides.
      await waitForChange(this.options.dir, Math.min(left, 30_000));
    }
  }

  /** The id a reader last took, kept so a manager resumes where it stopped. */
  async cursor(track: TicketRef): Promise<number> {
    try {
      const value = Number((await readFile(this.cursorFile(track), "utf8")).trim());
      return Number.isInteger(value) && value >= 0 ? value : 0;
    } catch (error) {
      if (isNotFound(error)) return 0;
      throw error;
    }
  }

  async setCursor(track: TicketRef, id: number): Promise<void> {
    await writeFileAtomic(this.cursorFile(track), `${id}\n`);
  }

  /** The path of the track's log, only for telling whether it changed; its lines are read through `read`. */
  fileFor(track: TicketRef): string {
    return join(this.options.dir, `${trackKey(track)}.jsonl`);
  }

  private cursorFile(track: TicketRef): string {
    return join(this.options.dir, `${trackKey(track)}.cursor`);
  }

  /** Skips a line that does not parse, such as one cut short by a crash. */
  private async readFile(file: string): Promise<KlyroEvent[]> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    const events: KlyroEvent[] = [];
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const parsed = readSchema.safeParse(JSON.parse(line));
        if (parsed.success) events.push(parsed.data);
      } catch {
        // a torn line
      }
    }
    return events;
  }
}

/** A file name for a track: `owner__repo__n`, lowercased, with only safe characters. */
export function trackKey(ref: TicketRef): string {
  return ticketPathSegments(ref).join("__").toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
}

/** Whole events, with the fields a newer Klyro added: a trim must not drop them. */
function lines(events: readonly KlyroEvent[]): string {
  return events.map((event) => `${JSON.stringify(event)}\n`).join("");
}
