import { randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { z } from "zod";
import { DAY } from "../clock.js";
import { DECISION_ID } from "../decisions/model.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { SAFE_NAME } from "../sessions/activity.js";
import { type KindCounts, PUSH_KINDS } from "./title.js";

/**
 * What waits for a push and which pushes were made (SPEC "Push
 * notifications"), in `<state>/identity/push-queue.json`. `src/push/notify.ts`
 * alone writes it, under a lock; the route `GET /push/items/{id}` reads it.
 *
 * It holds refs and times: no title, question, event detail, push token or key.
 */

/** The most items that wait, and that one push lists; further ones are only counted. */
export const MAX_ITEMS = 100;
const MAX_PUSHES = 1_000;
const PUSH_KEPT_MS = 7 * DAY;

/** Milliseconds since 1970, as `Clock` gives them. */
const time = z.int().min(0);
const counts = z.partialRecord(z.enum(PUSH_KINDS), z.int().min(1));

const seen = { at: z.iso.datetime(), seen: time };
const decisionItem = z.strictObject({ kind: z.enum(["decision", "merge"]), ...seen, decision: z.string().regex(DECISION_ID) });
const eventItem = z.strictObject({
  kind: z.enum(["question", "failed-checks"]),
  ...seen,
  track: z.string(),
  event: z.int().min(1),
  ticket: z.string().optional(),
  pr: z.string().optional(),
  session: z.string().regex(SAFE_NAME).optional(),
});
const itemSchema = z.union([decisionItem, eventItem]);
export type DecisionItem = z.infer<typeof decisionItem>;
export type EventItem = z.infer<typeof eventItem>;
export type PushItem = z.infer<typeof itemSchema>;

const madePush = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  at: time,
  items: z.array(itemSchema).max(MAX_ITEMS),
  /** The items that were only counted. */
  more: counts,
  /** The clients still to be served; none when the push is finished. */
  clients: z.array(z.strictObject({ client: z.string().min(1), tries: z.int().min(0), next: time })),
});
export type MadePush = z.infer<typeof madePush>;

/** The place in one track's log: the last event id read, or the time from which events count when there is no place yet. */
const place = z.union([z.strictObject({ track: z.string(), after: z.int().min(0) }), z.strictObject({ track: z.string(), from: time })]);

const queueSchema = z.strictObject({
  version: z.literal(1),
  /** When the last complete pass started. */
  lookedAt: time,
  /** The ids of the decisions already seen. */
  decisions: z.array(z.string().regex(DECISION_ID)),
  logs: z.array(place),
  waiting: z.strictObject({
    items: z.array(itemSchema).max(MAX_ITEMS),
    /** The items that are only counted, with the time the first of them was seen. */
    more: z.strictObject({ counts, since: time }).optional(),
  }),
  pushes: z.array(madePush).max(MAX_PUSHES),
});
export type PushQueue = z.infer<typeof queueSchema>;

/** The file is there but does not hold what it should. */
export class PushQueueDamagedError extends Error {
  constructor() {
    super("the list of push notifications is damaged");
    this.name = "PushQueueDamagedError";
  }
}

/** What a push's id stands for, as the API gives it. */
export interface PushItems {
  readonly items: ReadonlyArray<{ readonly kind: PushItem["kind"]; readonly at: string; readonly decision?: string; readonly track?: string; readonly ticket?: string; readonly pr?: string; readonly session?: string }>;
  readonly more?: number;
}

export class PushQueueStore {
  constructor(readonly file: string) {}

  get lock(): string {
    return `${this.file}.lock`;
  }

  /** The queue with its text, or undefined without a file. */
  async read(): Promise<{ readonly text: string; readonly queue: PushQueue } | undefined> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    try {
      return { text, queue: queueSchema.parse(JSON.parse(text)) };
    } catch {
      // Not the parser's own error: it can repeat a part of the file.
      throw new PushQueueDamagedError();
    }
  }

  async write(text: string): Promise<void> {
    await writeFileAtomic(this.file, text);
  }

  async remove(): Promise<void> {
    await rm(this.file, { force: true });
  }

  /** What the push with this id tells of; undefined for an id that is unknown or too old. */
  async items(id: string, now: number): Promise<PushItems | undefined> {
    const push = (await this.read())?.queue.pushes.find((p) => p.id === id);
    if (push === undefined || tooOld(push, now)) return undefined;
    const more = countOf(push.more);
    return {
      items: push.items.map((item) => {
        const { seen: _seen, ...shown } = item;
        if (!("event" in shown)) return shown;
        const { event: _event, ticket, pr, session, ...rest } = shown;
        return { ...rest, ...(ticket !== undefined ? { ticket } : {}), ...(pr !== undefined ? { pr } : {}), ...(session !== undefined ? { session } : {}) };
      }),
      ...(more > 0 ? { more } : {}),
    };
  }
}

/** The file's text; through the schema, so that nothing it would refuse is written. */
export const queueText = (queue: PushQueue): string => `${JSON.stringify(queueSchema.parse(queue), null, 2)}\n`;

export const countOf = (more: KindCounts): number => PUSH_KINDS.reduce((sum, kind) => sum + (more[kind] ?? 0), 0);

/** 128 random bits: it says nothing of what it stands for, and cannot be guessed. */
export const newPushId = (): string => randomBytes(16).toString("base64url");

const tooOld = (push: MadePush, now: number): boolean => now - push.at >= PUSH_KEPT_MS;

/** The pushes to keep: those not too old and, past the limit, without the oldest finished ones, then without the oldest. */
export function keptPushes(pushes: readonly MadePush[], now: number, limit: number = MAX_PUSHES): MadePush[] {
  const kept = pushes.filter((push) => !tooOld(push, now));
  while (kept.length > limit) {
    // They stand in the order they were made.
    const finished = kept.findIndex((push) => push.clients.length === 0);
    kept.splice(Math.max(finished, 0), 1);
  }
  return kept;
}
