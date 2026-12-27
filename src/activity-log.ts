import { stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "./clock.js";
import { appendPrivateLine, isNotFound, readTail, writeFileAtomic } from "./fsutil.js";
import { withLock } from "./lock.js";
import { safeText } from "./text.js";

/**
 * `activity-log.jsonl`: who made each of the owner's changes (SPEC "Actor on
 * every record"). One line per action in the web app or command in a terminal,
 * with its client, the device's id and whether a passkey or the app's key signed it; never a
 * value, a message or a token. It is a recent history: past 1 MiB only the
 * newest lines stay.
 */
export const ACTIVITY_CLIENTS = ["local-browser", "remote-browser", "mobile", "mcp", "cli"] as const;
/** Past this size the file is cut to its newest `KEPT_LINES` lines. */
export const MAX_ACTIVITY_BYTES = 1024 * 1024;
export const KEPT_LINES = 2_000;
export const MAX_SUBJECT = 200;
/**
 * An action is already done when its line is written, so the owner's answer waits only this long at a lock another
 * process holds. The limit is per append, from its own turn on: appends made at once wait behind each other.
 */
const LOCK = { waitMs: 2_000, retryMs: 50 } as const;

const entrySchema = z.strictObject({
  at: z.iso.datetime(),
  actor: z.strictObject({ client: z.enum(ACTIVITY_CLIENTS), device: z.string().min(1).nullable() }),
  signed: z.boolean(),
  /** Any name: one this build does not know, from another version, stays readable. */
  action: z.string().min(1).max(100),
  subject: z.string().max(MAX_SUBJECT).optional(),
  /** False when the action failed or may be incomplete. */
  ok: z.boolean(),
});
export type ActivityEntry = z.infer<typeof entrySchema>;
export type ActivityActor = ActivityEntry["actor"];

/** As many whole ids as a subject holds, or the `room` left in one, then how many it leaves out. */
export function idsThatFit(ids: readonly string[], room = MAX_SUBJECT): string {
  // Counted as the log writes them, so that no id is cut there.
  const escaped = ids.map(safeText);
  for (let kept = escaped.length; kept > 0; kept--) {
    const text = escaped.slice(0, kept).join(" ") + (kept < escaped.length ? ` +${escaped.length - kept} more` : "");
    if (text.length <= room) return text;
  }
  return `+${escaped.length} more`;
}

export function activityLogFile(stateDir: string): string {
  return join(stateDir, "activity-log.jsonl");
}

export class ActivityLog {
  readonly file: string;
  /** The last append asked for: appends of one process take turns here, and wait at the lock only for another process. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: { readonly stateDir: string; readonly clock: Clock }) {
    this.file = activityLogFile(deps.stateDir);
  }

  /** Adds one line, its subject escaped and cut to `MAX_SUBJECT`. Throws when the line cannot be written, or the lock stays held. */
  append(entry: Omit<ActivityEntry, "at">): Promise<void> {
    const next = this.queue.then(() => this.write(entry));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async write(entry: Omit<ActivityEntry, "at">): Promise<void> {
    const { actor, signed, action, subject, ok } = entry;
    await withLock(`${this.file}.lock`, { clock: this.deps.clock, ...LOCK }, async () => {
      const at = new Date(this.deps.clock.now()).toISOString();
      const line = JSON.stringify({ at, actor, signed, action, ...(subject !== undefined ? { subject: safeText(subject).slice(0, MAX_SUBJECT) } : {}), ok });
      // A write cut short, as on a full disk, must not take this line with it.
      await appendPrivateLine(this.file, (await this.endsTorn()) ? `\n${line}` : line);
      // The line is saved: a cut that fails is tried again after the next one.
      await this.cut().catch(() => undefined);
    });
  }

  /** The newest `limit` entries, newest first. A line that does not parse, or has a field or client this build does not know, is skipped. */
  async read(limit: number): Promise<ActivityEntry[]> {
    const entries: ActivityEntry[] = [];
    for (const line of (await this.lines()).reverse()) {
      if (entries.length >= limit) break;
      const entry = parseLine(line);
      if (entry !== undefined) entries.push(entry);
    }
    return entries;
  }

  private async lines(): Promise<string[]> {
    try {
      return (await readTail(this.file, Number.POSITIVE_INFINITY)).split("\n").filter((line) => line !== "");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
  }

  private async endsTorn(): Promise<boolean> {
    try {
      const last = await readTail(this.file, 1);
      return last !== "" && last !== "\n";
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  private async cut(): Promise<void> {
    if ((await stat(this.file)).size <= MAX_ACTIVITY_BYTES) return;
    await writeFileAtomic(this.file, `${(await this.lines()).slice(-KEPT_LINES).join("\n")}\n`);
  }
}

function parseLine(line: string): ActivityEntry | undefined {
  try {
    return entrySchema.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}
