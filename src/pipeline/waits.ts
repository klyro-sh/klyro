import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../fsutil.js";
import { parseChangeRef, parseTicketRef } from "../refs.js";
import { STALL_CAUSES, type StallEntry } from "./state.js";

// runner-waits.json: the ready tickets the runner last found held behind a
// ticket whose worker has stalled. Only the runner writes it; the Now page
// reads it and shows a wait only while clerk.json's matching stall stands.

function parses(parse: (text: string) => unknown): (text: string) => boolean {
  return (text) => {
    try {
      parse(text);
      return true;
    } catch {
      return false;
    }
  };
}

const ticketText = z.string().refine(parses(parseTicketRef), "not a ticket ref");

const waitSchema = z.strictObject({
  track: ticketText,
  ticket: ticketText,
  other: ticketText,
  pull: z.string().refine(parses(parseChangeRef), "not a change ref").optional(),
  session: z.string(),
  cause: z.enum(STALL_CAUSES),
  since: z.number(),
});

/** The file as a whole; each wait is checked on its own, so one bad wait drops only itself. */
const fileSchema = z.strictObject({ version: z.literal(1), at: z.number(), waits: z.array(z.unknown()) });

/** A ready ticket held behind `other`, whose worker `session` has stalled since `since`. */
export type RunnerWait = z.infer<typeof waitSchema>;

export function waitsFile(stateDir: string): string {
  return join(stateDir, "runner-waits.json");
}

/** The runner's waits file. A missing, unparsable or invalid file reads as no waits. */
export class RunnerWaitsStore {
  constructor(private readonly deps: { readonly stateDir: string }) {}

  async read(): Promise<RunnerWait[]> {
    let text: string;
    try {
      text = await readFile(waitsFile(this.deps.stateDir), "utf8");
    } catch {
      // Missing or unreadable: the lines stay hidden until the next runner run writes it.
      return [];
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return [];
    }
    const file = fileSchema.safeParse(raw);
    if (!file.success) return [];
    const waits: RunnerWait[] = [];
    for (const item of file.data.waits) {
      const wait = waitSchema.safeParse(item);
      if (wait.success) waits.push(wait.data);
    }
    return waits;
  }

  async write(at: number, waits: readonly RunnerWait[]): Promise<void> {
    await writeFileAtomic(waitsFile(this.deps.stateDir), `${JSON.stringify({ version: 1, at, waits }, null, 2)}\n`);
  }
}

/** Whether `entry` is the stall a wait was recorded for: the same worker session (any case), cause and start. */
export function sameStall(wait: Pick<RunnerWait, "session" | "cause" | "since">, entry: StallEntry): boolean {
  return (
    entry.role === "worker" &&
    entry.session !== undefined &&
    entry.session.toLowerCase() === wait.session.toLowerCase() &&
    entry.cause === wait.cause &&
    entry.since === wait.since
  );
}

/** The waits whose stall still stands in clerk.json's watchdog entries. */
export function liveWaits(waits: readonly RunnerWait[], stalls: readonly StallEntry[]): RunnerWait[] {
  return waits.filter((w) => stalls.some((e) => sameStall(w, e)));
}
