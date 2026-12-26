import type { Clock } from "../clock.js";
import { safeText } from "../text.js";
import type { EgressRefusal } from "./proxy.js";

/**
 * What `klyro egress serve` logs, one line each (SPEC.md "The egress proxy").
 * A worker decides how often it is refused and for which host, so those lines
 * are limited per session. No line holds a token or anything else of a request
 * or a file; callers pass only Klyro's own words, error codes and ports.
 */

const LINES_A_MINUTE = 20;
const MINUTE_MS = 60_000;
/** How long a printed refusal is not printed again. */
const REPEAT_MS = 60 * MINUTE_MS;
/** As many as can be printed in an hour. */
const MAX_REMEMBERED = 1_200;

interface SessionLog {
  /** The problem last printed, while it lasts. */
  problem?: string | undefined;
  /** When the running minute's first line was printed. */
  minuteFrom?: number | undefined;
  printed: number;
  dropped: number;
  /** When each refusal was printed, oldest first. */
  readonly refusals: Map<string, number>;
}

/** The code of an error, or UNKNOWN: a message could hold a path or a token. */
export function errorCode(error: unknown): string {
  return knownCode((error as { code?: unknown } | null | undefined)?.code);
}

function knownCode(code: unknown): string {
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "UNKNOWN";
}

export class EgressLog {
  private readonly sessions = new Map<string, SessionLog>();
  private machineProblem: string | undefined;

  constructor(
    private readonly clock: Pick<Clock, "now">,
    /** Writes one line, with its line end. */
    private readonly write: (text: string) => void,
  ) {}

  /** An event that is always printed. */
  event(text: string, session?: string): void {
    try {
      this.write(`${session === undefined ? "" : `${session}: `}${text}\n`);
    } catch {
      // A line that cannot be written is dropped: the proxy goes on.
    }
  }

  /** A problem that lasts: printed once, and again when it changes or came back. Without a session it is the machine's. */
  problem(text: string, session?: string): void {
    const before = session === undefined ? this.machineProblem : this.of(session).problem;
    if (before === text) return;
    if (session === undefined) this.machineProblem = text;
    else this.of(session).problem = text;
    this.event(text, session);
  }

  /** A scan found no problem. */
  fine(session?: string): void {
    if (session === undefined) this.machineProblem = undefined;
    else this.of(session).problem = undefined;
  }

  refusal(session: string, { host, port, reason }: EgressRefusal): void {
    const log = this.of(session);
    const now = this.clock.now();
    const key = `${reason} ${port} ${host}`;
    const printedAt = log.refusals.get(key);
    if (printedAt !== undefined && now - printedAt < REPEAT_MS) return;
    if (!this.limited(session, log, now, `refused ${safeText(host)}:${port}: ${reason}`)) return;
    // Deleted first, so that it moves to the end, among the newest.
    log.refusals.delete(key);
    if (log.refusals.size >= MAX_REMEMBERED) log.refusals.delete(log.refusals.keys().next().value!);
    log.refusals.set(key, now);
  }

  error(session: string, code: string): void {
    this.limited(session, this.of(session), this.clock.now(), `error ${knownCode(code)}`);
  }

  /** Prints the counts of the minutes that are over. Each scan calls it. */
  tick(): void {
    const now = this.clock.now();
    for (const [session, log] of this.sessions) this.endMinute(session, log, now);
  }

  /** Forgets every session but those in `present`: their files are gone. */
  keepOnly(present: ReadonlySet<string>): void {
    for (const session of this.sessions.keys()) if (!present.has(session)) this.forget(session);
  }

  forget(session: string): void {
    const log = this.sessions.get(session);
    if (log === undefined) return;
    this.printDropped(session, log);
    this.sessions.delete(session);
  }

  /** The process ends: prints every count that is left. */
  end(): void {
    this.keepOnly(new Set());
  }

  /** How many refusals of a session are remembered. */
  remembered(session: string): number {
    return this.sessions.get(session)?.refusals.size ?? 0;
  }

  private of(session: string): SessionLog {
    let log = this.sessions.get(session);
    if (log === undefined) {
      log = { printed: 0, dropped: 0, refusals: new Map() };
      this.sessions.set(session, log);
    }
    return log;
  }

  /** Prints a line that a worker can cause, or counts it once the minute's lines are used up. */
  private limited(session: string, log: SessionLog, now: number, text: string): boolean {
    this.endMinute(session, log, now);
    if (log.printed >= LINES_A_MINUTE) {
      log.dropped++;
      return false;
    }
    log.minuteFrom ??= now;
    log.printed++;
    this.event(text, session);
    return true;
  }

  private endMinute(session: string, log: SessionLog, now: number): void {
    if (log.minuteFrom === undefined) return;
    const passed = now - log.minuteFrom;
    // Below 0 the clock was set back; the limit would otherwise last until it caught up.
    if (passed >= 0 && passed < MINUTE_MS) return;
    this.printDropped(session, log);
    log.minuteFrom = undefined;
    log.printed = 0;
  }

  private printDropped(session: string, log: SessionLog): void {
    if (log.dropped > 0) this.event(`${log.dropped} more refusals and errors in a minute, not printed`, session);
    log.dropped = 0;
  }
}
