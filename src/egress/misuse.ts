import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { After, Clock } from "../clock.js";
import { isTrackKey, MAX_SECRETS } from "../environments/model.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { LockTimeoutError, withLock } from "../lock.js";
import { SECRET_NAME } from "../secret-store/store.js";
import { SAFE_NAME } from "../sessions/activity.js";
import { errorCode } from "./serve-log.js";
import type { SecretMisuse } from "./tls-end.js";

/**
 * The record of misused placeholders, `<state>/misuse.json` (SPEC.md
 * "Injection", "Misuse"): one entry per session, which `klyro egress serve`
 * writes and the clerk reads (src/pipeline/secret-misuse.ts). A worker decides
 * how often it misuses a placeholder and, under a `*.` host, the host's name,
 * so everything here has a limit. It holds no value and, but for the host, no
 * text of a request.
 */

/** Where a placeholder stood. */
export const MISUSE_PLACES = ["plain", "host", "path", "query", "header", "body"] as const satisfies readonly SecretMisuse["place"][];

const MAX_SESSIONS = 1_000;
const MAX_HOST_LENGTH = 255;
/** Between two writes, unless something new came, and always after an attempt that failed or left something out. */
const WRITE_EVERY_MS = 10_000;
/** With the last retry, a wait for the lock ends within 5 seconds. */
const LOCK_RETRY_MS = 500;
const LOCK_WAIT_MS = 5_000 - LOCK_RETRY_MS;
/** What the last writes get after the closes of the shutdown. */
const END_MS = 1_000;

const placeSchema = z.strictObject({
  place: z.enum(MISUSE_PLACES),
  /** The host of the first misuse at this place. Under a `*.` host a worker chose its name. */
  host: z.string().max(MAX_HOST_LENGTH),
  count: z.int().min(1),
});
const entrySchema = z.strictObject({
  session: z.string().regex(SAFE_NAME),
  /** As the session's egress file had it at the newest misuse. */
  track: z.string().refine(isTrackKey),
  /** Never changes, and differs from that of every earlier entry of the session: with the session it names the entry. */
  first: z.iso.datetime(),
  last: z.iso.datetime(),
  secrets: z
    .array(z.strictObject({ secret: z.string().regex(SECRET_NAME), places: z.array(placeSchema).min(1).max(MISUSE_PLACES.length) }))
    .min(1)
    .max(MAX_SECRETS),
});
const recordSchema = z.strictObject({ version: z.literal(1), sessions: z.array(entrySchema).max(MAX_SESSIONS) });

export type MisuseEntry = z.infer<typeof entrySchema>;

/** The file is there and is not a record. It quotes nothing of it. */
export class MisuseRecordError extends Error {
  constructor(readonly code: "NOT_JSON" | "BAD_FIELDS") {
    super(code);
  }
}

export function misuseFile(stateDir: string): string {
  return join(stateDir, "misuse.json");
}

/** The entries, none when there is no file. Throws when it cannot be read or is no record. */
export async function readMisuses(stateDir: string): Promise<MisuseEntry[]> {
  let text: string;
  try {
    text = await readFile(misuseFile(stateDir), "utf8");
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new MisuseRecordError("NOT_JSON");
  }
  const parsed = recordSchema.safeParse(raw);
  if (!parsed.success) throw new MisuseRecordError("BAD_FIELDS");
  return parsed.data.sessions;
}

/** The misuses of one session that are not in the file yet. */
interface Counted {
  track: string;
  first: number;
  last: number;
  /** By secret, then by place. */
  readonly secrets: Map<string, Map<SecretMisuse["place"], { host: string; count: number }>>;
}

/** What is kept of a session once its misuses are in the file. */
interface Written {
  /** The `first` of its last entry. */
  first: number;
  /** The secrets and places written, as `placeKey` gives them. */
  readonly places: Set<string>;
}

const placeKey = (secret: string, place: string): string => `${secret} ${place}`;

/** Adds the later misuses of a session to its earlier ones, which keep their hosts. */
function addLater(earlier: Counted, later: Counted): void {
  earlier.track = later.track;
  earlier.last = later.last;
  for (const [secret, places] of later.secrets) {
    let known = earlier.secrets.get(secret);
    if (known === undefined) earlier.secrets.set(secret, (known = new Map()));
    for (const [place, { host, count }] of places) {
      const at = known.get(place);
      if (at === undefined) known.set(place, { host, count });
      else at.count += count;
    }
  }
}

export interface MisuseRecorderDeps {
  readonly stateDir: string;
  readonly clock: Clock;
  readonly after: After;
  /** Prints one line of the process's log. */
  readonly log: (text: string) => void;
  /** `writeFileAtomic`, unless a test passes its own. */
  readonly write?: (file: string, content: string) => Promise<void>;
}

/**
 * Counts the misuses of every session in memory and adds them to the file, one
 * write at a time: at once for a secret and place not written yet in this
 * process, else at most once in 10 seconds. Whatever fails leaves the file as
 * it is and the counts in memory, and is tried again. Nothing waits for it
 * but `end`.
 */
export class MisuseRecorder {
  private pending = new Map<string, Counted>();
  private readonly written = new Map<string, Written>();
  private running: Promise<void> | undefined;
  /** The 10 seconds after an attempt. A `strict` pause holds back also what is new. */
  private pause: { readonly strict: boolean; readonly cancel: () => void } | undefined;
  private stopping = false;
  private ended = false;
  private failureTold = false;
  private fullTold = false;
  /** The sessions whose entry had no room for one more secret, each told once. */
  private readonly fullEntries = new Set<string>();

  constructor(private readonly deps: MisuseRecorderDeps) {}

  record(session: string, track: string, { secret, host, place }: SecretMisuse): void {
    if (this.ended) return;
    const now = this.deps.clock.now();
    const one: Counted = { track, first: now, last: now, secrets: new Map([[secret, new Map([[place, { host: host.slice(0, MAX_HOST_LENGTH), count: 1 }]])]]) };
    const known = this.pending.get(session);
    if (known === undefined) this.pending.set(session, one);
    else addLater(known, one);
    if (this.stopping || this.running !== undefined) return;
    if (this.pause === undefined || (!this.pause.strict && !this.isWritten(session, secret, place))) this.start();
  }

  /** The shutdown began: writes at once what there is, and from now on only when `end` asks. */
  stop(): void {
    this.stopping = true;
    this.pause?.cancel();
    this.pause = undefined;
    if (this.running === undefined && this.pending.size > 0) this.start();
  }

  /** After `stop`: writes what is left once the write that still runs has ended. Both get one second together. */
  async end(): Promise<void> {
    if (this.running !== undefined || this.pending.size > 0) {
      let cancel = (): void => {};
      const late = new Promise<void>((resolve) => (cancel = this.deps.after(END_MS, resolve)));
      await Promise.race([this.finish(), late]);
      cancel();
    }
    this.ended = true;
  }

  /** Resolves once no attempt to write runs. */
  async settled(): Promise<void> {
    while (this.running !== undefined) await this.running;
  }

  private async finish(): Promise<void> {
    await this.running;
    if (this.ended || this.pending.size === 0) return;
    this.start();
    await this.running;
  }

  private isWritten(session: string, secret: string, place: string): boolean {
    return this.written.get(session)?.places.has(placeKey(secret, place)) === true;
  }

  private hasNew(): boolean {
    for (const [session, { secrets }] of this.pending) {
      for (const [secret, places] of secrets) for (const place of places.keys()) if (!this.isWritten(session, secret, place)) return true;
    }
    return false;
  }

  private start(): void {
    this.pause?.cancel();
    this.pause = undefined;
    this.running = this.attempt().then((strict) => {
      this.running = undefined;
      if (this.stopping) return;
      if (!strict && this.hasNew()) return this.start();
      const cancel = this.deps.after(WRITE_EVERY_MS, () => {
        this.pause = undefined;
        if (this.pending.size > 0) this.start();
      });
      this.pause = { strict, cancel };
    });
  }

  /** One try to write all there is. Never rejects; true when it failed or left something out. */
  private async attempt(): Promise<boolean> {
    const { stateDir, clock } = this.deps;
    try {
      return await withLock(`${misuseFile(stateDir)}.lock`, { clock, waitMs: LOCK_WAIT_MS, retryMs: LOCK_RETRY_MS }, () => this.write());
    } catch (error) {
      if (!this.failureTold && !this.ended) {
        this.deps.log(`misused placeholders cannot be written to misuse.json, and are kept in memory until they can: ${error instanceof LockTimeoutError ? "LOCKED" : errorCode(error)}`);
      }
      this.failureTold = true;
      return true;
    }
  }

  /** Adds the counts to the file, with its lock held; true when something found no room. */
  private async write(): Promise<boolean> {
    const { stateDir, write = writeFileAtomic } = this.deps;
    const entries = await readMisuses(stateDir);
    // The shutdown stopped waiting for this write.
    if (this.ended) return true;
    const taken = this.pending;
    this.pending = new Map();
    const { added, leftOut } = this.addTo(entries, taken);
    if (added.size === 0) return leftOut;
    try {
      await write(misuseFile(stateDir), `${JSON.stringify({ version: 1, sessions: entries })}\n`);
    } catch (error) {
      for (const [session, later] of this.pending) {
        const earlier = taken.get(session);
        if (earlier === undefined) taken.set(session, later);
        else addLater(earlier, later);
      }
      this.pending = taken;
      throw error;
    }
    this.failureTold = false;
    for (const [entry, keys] of added) {
      const before = this.written.get(entry.session);
      this.written.set(entry.session, { first: Date.parse(entry.first), places: new Set([...(before?.places ?? []), ...keys]) });
    }
    return leftOut;
  }

  /** Changes `entries`, and says which got which secrets and places, and whether something found no room. */
  private addTo(entries: MisuseEntry[], counted: ReadonlyMap<string, Counted>): { added: Map<MisuseEntry, string[]>; leftOut: boolean } {
    const added = new Map<MisuseEntry, string[]>();
    let leftOut = false;
    const bySession = new Map(entries.map((entry) => [entry.session, entry]));
    if (entries.length < MAX_SESSIONS) this.fullTold = false;
    for (const [session, { track, first, last, secrets }] of counted) {
      let entry = bySession.get(session);
      if (entry === undefined) {
        if (entries.length >= MAX_SESSIONS) {
          leftOut = true;
          if (!this.fullTold) this.deps.log(`misuse.json is full with ${MAX_SESSIONS} sessions, so the misused placeholders of any other session are only in this log`);
          this.fullTold = true;
          continue;
        }
        // An earlier entry that was removed never comes back under its own `first`.
        const from = Math.max(first, (this.written.get(session)?.first ?? -Infinity) + 1);
        entry = { session, track, first: new Date(from).toISOString(), last: new Date(from).toISOString(), secrets: [] };
        entries.push(entry);
      }
      entry.track = track;
      if (last > Date.parse(entry.last)) entry.last = new Date(last).toISOString();
      const keys: string[] = [];
      for (const [secret, places] of secrets) {
        let known = entry.secrets.find((s) => s.secret === secret);
        if (known === undefined) {
          // Only a session that started again with other secrets can have more than fit.
          if (entry.secrets.length >= MAX_SECRETS) {
            leftOut = true;
            if (!this.fullEntries.has(session)) this.deps.log(`${session}: its entry in misuse.json is full with ${MAX_SECRETS} secrets, so the misused placeholders of any other secret are only in this log`);
            this.fullEntries.add(session);
            continue;
          }
          entry.secrets.push((known = { secret, places: [] }));
        }
        for (const [place, { host, count }] of places) {
          const at = known.places.find((p) => p.place === place);
          if (at === undefined) known.places.push({ place, host, count });
          else at.count += count;
          keys.push(placeKey(secret, place));
        }
      }
      if (keys.length > 0) added.set(entry, keys);
    }
    return { added, leftOut };
  }
}
