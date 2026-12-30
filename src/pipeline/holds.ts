/**
 * Why a manager put a ticket on hold and until when (`klyro ticket status
 * <issue> held --reason --until`), kept in holds.json for the Board alone. No
 * code acts on it: neither the reason nor the time allows, ends or delays
 * anything.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { formatTicketRef, type TicketRef } from "../refs.js";
import { InvalidRequest } from "../refusal.js";
import { cleanText, hasUnsafeChar, safeText } from "../text.js";

/** The longest reason, in characters. */
const MAX_REASON = 200;

/** How far ahead a hold's time may be. */
const MAX_AHEAD_MS = 30 * 24 * 60 * 60_000;

/** What was typed with a hold, unchecked. */
export interface HoldInput {
  readonly reason?: string;
  readonly until?: string;
}

/** What a manager says of a hold: at least one of the two. */
export interface HoldNote {
  readonly reason?: string;
  /** ISO 8601, in UTC. */
  readonly until?: string;
}

declare const checked: unique symbol;

/** A note that `parseHoldNote` checked: the only kind the store takes. */
export type CheckedHoldNote = HoldNote & { readonly [checked]: true };

const holdSchema = z
  .strictObject({
    /** `owner/repo#n`, or another tracker's ref, in lower case. */
    ticket: z.string().min(1),
    at: z.iso.datetime(),
    reason: z.string().min(1).optional(),
    until: z.iso.datetime().optional(),
  })
  .refine((hold) => hold.reason !== undefined || hold.until !== undefined, "needs a reason or an until");
const holdsFileSchema = z.strictObject({ version: z.literal(1), holds: z.array(holdSchema) });

type HoldEntry = z.infer<typeof holdSchema>;

export function holdsFile(stateDir: string): string {
  return join(stateDir, "holds.json");
}

/** The key a ticket's hold is stored under. */
export function holdKey(ticket: TicketRef): string {
  return formatTicketRef(ticket).toLowerCase();
}

function reasonOf(text: string): string {
  let clean: string;
  try {
    clean = cleanText(text, "--reason", MAX_REASON);
  } catch (error) {
    throw new InvalidRequest((error as Error).message);
  }
  if (hasUnsafeChar(clean)) throw new InvalidRequest("--reason holds a control or direction character; write it without");
  // The Board goes on after it: "On hold: <reason>, until 19:14".
  const reason = clean.replace(/\.$/, "").trimEnd();
  if (reason === "") throw new InvalidRequest("--reason is empty");
  return reason;
}

const untilSchema = z.iso.datetime({ offset: true });

function untilOf(text: string, now: number): string {
  // The schema needs the seconds, which may be left out here.
  const full = text.replace(/^([\d-]+T\d\d:\d\d)(?=Z|[+-])/, "$1:00");
  const at = untilSchema.safeParse(full).success ? Date.parse(full) : Number.NaN;
  if (Number.isNaN(at)) throw new InvalidRequest(`--until "${safeText(text)}" is not a date and time with Z or an offset, such as 2026-12-29T13:24Z`);
  if (at <= now) throw new InvalidRequest(`--until ${text} has passed; give a time after now`);
  if (at - now > MAX_AHEAD_MS) throw new InvalidRequest(`--until ${text} is more than 30 days ahead`);
  return new Date(at).toISOString();
}

/** Checks what was typed with a hold; undefined when neither was given. */
export function parseHoldNote(input: HoldInput, now: number): CheckedHoldNote | undefined {
  if (input.reason === undefined && input.until === undefined) return undefined;
  return {
    ...(input.reason !== undefined ? { reason: reasonOf(input.reason) } : {}),
    ...(input.until !== undefined ? { until: untilOf(input.until, now) } : {}),
  } as CheckedHoldNote;
}

/** The lines `klyro ticket status` prints of a hold's note. */
export function holdNoteLines(note: HoldNote): string[] {
  return [
    ...(note.reason !== undefined ? [`Reason: ${note.reason}`] : []),
    ...(note.until !== undefined ? [`Until: ${note.until.slice(0, 16).replace("T", " ")} UTC`] : []),
  ];
}

/** The reasons and times of the holds, in `<state>/holds.json`. A file that does not parse is never overwritten. */
export class HoldStore {
  constructor(private readonly deps: { readonly stateDir: string; readonly clock: Clock }) {}

  /** Each hold's note by its ticket's lowercased ref. Fails when the file cannot be read. */
  async read(): Promise<ReadonlyMap<string, HoldNote>> {
    return new Map(
      (await this.load()).map(({ ticket, reason, until }) => [ticket, { ...(reason !== undefined ? { reason } : {}), ...(until !== undefined ? { until } : {}) }]),
    );
  }

  /** Records a hold's note in place of the one the ticket had. */
  async put(ticket: TicketRef, note: CheckedHoldNote): Promise<void> {
    const key = holdKey(ticket);
    await this.change((holds) => [...holds.filter((h) => h.ticket !== key), { ticket: key, at: new Date(this.deps.clock.now()).toISOString(), ...note }]);
  }

  /** Removes the notes under these keys (`holdKey`); takes the lock and writes only when there is one. */
  async remove(tickets: readonly string[]): Promise<void> {
    const keys = new Set(tickets);
    const gone = (hold: HoldEntry) => keys.has(hold.ticket);
    if (!(await this.load()).some(gone)) return;
    await this.change((holds) => (holds.some(gone) ? holds.filter((h) => !gone(h)) : undefined));
  }

  /** Changes the file under its lock; `next` gives undefined to leave it as it is. */
  private async change(next: (holds: readonly HoldEntry[]) => readonly HoldEntry[] | undefined): Promise<void> {
    await withLock(join(this.deps.stateDir, "holds.lock"), { clock: this.deps.clock, waitMs: 60_000, retryMs: 100 }, async () => {
      const holds = next(await this.load());
      if (holds !== undefined) await writeFileAtomic(holdsFile(this.deps.stateDir), `${JSON.stringify({ version: 1, holds }, null, 2)}\n`);
    });
  }

  private async load(): Promise<HoldEntry[]> {
    const file = holdsFile(this.deps.stateDir);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    const broken = (why: string) => new Error(`${file} cannot be read as Klyro's record of holds (${safeText(why)}); fix it or move it away`);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw broken((error as Error).message);
    }
    const parsed = holdsFileSchema.safeParse(raw);
    if (!parsed.success) throw broken(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    return parsed.data.holds;
  }
}
