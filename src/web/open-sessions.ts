import type { Clock } from "../clock.js";
import { type IdentityStore, type SessionClaim, TOUCH_EVERY_MS } from "../identity/store.js";

/**
 * How often what is open is held against the sign-in sessions. With the read
 * itself it stays under 5 seconds, and with the 5 seconds a sign-in setting
 * may be old (`signInConfig` in src/context.ts) under 10.
 */
export const SESSION_LOOK_MS = 4_000;
/** The other side has this long to take the end of a stream or terminal; then its connection is cut. */
export const CUT_AFTER_MS = 2_000;

export interface OpenSessionsDeps {
  readonly identity: Pick<IdentityStore, "check" | "live">;
  readonly signInConfig: { signInOn(): Promise<boolean> };
  readonly clock: Clock;
  /** Starts the timer; tests pass their own. */
  readonly every?: (ms: number, fn: () => void) => () => void;
  readonly log?: ((line: string) => void) | undefined;
}

/** One stream or terminal that is open. */
export interface OpenEntry {
  /** Counts as use of its session, written at most once a minute. */
  used(): void;
  /** It closed by itself. */
  release(): void;
}

interface Entry {
  /** Undefined when it was opened without a token this page could take: it ends once sign-in is on. */
  readonly claim: SessionClaim | undefined;
  readonly end: () => void;
  /** Before this time a use is on record already, so it needs no read. */
  nextUse: number;
}

/**
 * The event streams and web terminals open on both pages, each of which lives
 * only as long as a new request with its token would be let in (SPEC
 * "Identity"). One timer looks after all of them, only while one is open, and
 * a look reads each sign-in file at most once. A look is not use of a session.
 */
export class OpenSessions {
  private readonly entries = new Set<Entry>();
  private stopTimer: (() => void) | undefined;
  private running: Promise<void> | undefined;
  private next: Promise<void> | undefined;

  constructor(private readonly deps: OpenSessionsDeps) {}

  /** How many are open. */
  get size(): number {
    return this.entries.size;
  }

  /** Watches one that was just let in. `end` runs at most once, and must free what it holds without waiting for the other side. */
  open(claim: SessionClaim | undefined, end: () => void): OpenEntry {
    const entry: Entry = { claim, end, nextUse: 0 };
    this.entries.add(entry);
    this.stopTimer ??= (this.deps.every ?? defaultEvery)(SESSION_LOOK_MS, () => void this.look());
    // Its session may have ended between the check that let it in and now.
    void this.look();
    return {
      used: () => void this.use(entry),
      release: () => this.remove(entry),
    };
  }

  /** Ends what is no longer let in. Resolves after a look that began after this call, so a change made before it counts. */
  look(): Promise<void> {
    if (this.running === undefined) {
      // It never rejects: the look that waits for this one, and every later one, must still run.
      this.running = this.lookNow()
        .catch((error: unknown) => this.deps.log?.(`the look at what is open failed: ${(error as Error).message}`))
        .finally(() => {
          this.running = undefined;
        });
      return this.running;
    }
    this.next ??= this.running.then(() => {
      this.next = undefined;
      return this.look();
    });
    return this.next;
  }

  private async lookNow(): Promise<void> {
    const entries = [...this.entries];
    if (entries.length === 0 || !(await this.signInOn())) return;
    const claimed = entries.flatMap((entry) => (entry.claim !== undefined ? [{ entry, claim: entry.claim }] : []));
    // What cannot be read lets nobody in.
    const live = claimed.length === 0 ? [] : await this.deps.identity.live(claimed.map((c) => c.claim)).catch(() => []);
    const kept = new Set<Entry>();
    claimed.forEach(({ entry }, i) => {
      const session = live[i];
      if (session === undefined) return;
      kept.add(entry);
      entry.nextUse = Math.max(entry.nextUse, Date.parse(session.lastSeenAt) + TOUCH_EVERY_MS);
    });
    for (const entry of entries) {
      if (kept.has(entry) || !this.remove(entry)) continue;
      try {
        entry.end();
      } catch (error) {
        this.deps.log?.(`a stream or terminal whose session ended could not be closed: ${(error as Error).message}`);
      }
    }
  }

  private async use(entry: Entry): Promise<void> {
    const now = this.deps.clock.now();
    if (entry.claim === undefined || now < entry.nextUse) return;
    entry.nextUse = now + TOUCH_EVERY_MS;
    // With sign-in off nothing is checked against a session.
    if (!(await this.signInOn())) return;
    const { token, origin, peer } = entry.claim;
    const session = await this.deps.identity.check(token, origin, peer);
    if (session === undefined) return this.look();
    // The use on record may be older than this one, by less than a minute.
    entry.nextUse = Date.parse(session.lastSeenAt) + TOUCH_EVERY_MS;
  }

  /** Fails closed, as for a request: when nobody can say, sign-in is on. */
  private async signInOn(): Promise<boolean> {
    try {
      return await this.deps.signInConfig.signInOn();
    } catch {
      return true;
    }
  }

  private remove(entry: Entry): boolean {
    const was = this.entries.delete(entry);
    if (this.entries.size === 0) {
      this.stopTimer?.();
      this.stopTimer = undefined;
    }
    return was;
  }
}

function defaultEvery(ms: number, fn: () => void): () => void {
  const timer = setInterval(fn, ms);
  timer.unref();
  return () => clearInterval(timer);
}
