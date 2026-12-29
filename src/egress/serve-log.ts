import type { Clock } from "../clock.js";
import { safeText } from "../text.js";
import type { EgressRefusal } from "./proxy.js";
import type { SecretMisuse, SecretUse } from "./tls-end.js";

/**
 * What `klyro egress serve` logs, one line each (SPEC.md "The egress proxy").
 * A worker decides how often it is refused, uses a secret or misuses one, and
 * for which host, so those lines are limited per session, each kind on its own:
 * a worker cannot hide one behind another. No line holds a token, a path, a
 * value or a text of a file; callers pass only Klyro's own words, error codes
 * and ports.
 */

const LINES_A_MINUTE = 20;
const MINUTE_MS = 60_000;
/** As many as can be printed in an hour. */
const MAX_REMEMBERED = 1_200;

/** The kinds of line a worker can cause: how long a printed one is not printed again, and what a count of the rest calls them. */
const KINDS = {
  refusals: { repeatMs: 60 * MINUTE_MS, called: "refusals and errors" },
  uses: { repeatMs: 60 * MINUTE_MS, called: "uses" },
  misuses: { repeatMs: MINUTE_MS, called: "misuses" },
} as const;
type Kind = keyof typeof KINDS;
const ALL_KINDS = Object.keys(KINDS) as Kind[];

interface KindLog {
  /** When the running minute's first line was printed. */
  minuteFrom?: number | undefined;
  printed: number;
  dropped: number;
  /** When each line was printed, oldest first. */
  readonly remembered: Map<string, number>;
}

interface SessionLog {
  /** The problem last printed, while it lasts. */
  problem?: string | undefined;
  readonly kinds: Readonly<Record<Kind, KindLog>>;
}

const newKind = (): KindLog => ({ printed: 0, dropped: 0, remembered: new Map() });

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
    this.once(session, "refusals", `refused ${safeText(host)}:${port}: ${reason}`);
  }

  /** A secret whose value went out to a host. Its path is not printed. */
  use(session: string, { secret, host, method, status }: SecretUse): void {
    this.once(session, "uses", `used ${secret} on ${safeText(host)}: ${safeText(method)} ${status}`);
  }

  /** A placeholder where it may not stand. */
  misuse(session: string, { secret, host, place }: SecretMisuse): void {
    this.once(session, "misuses", `misused ${secret} on ${safeText(host)}: ${place}`);
  }

  error(session: string, code: string): void {
    this.limited(session, "refusals", this.clock.now(), `error ${knownCode(code)}`);
  }

  /** Prints the counts of the minutes that are over. Each scan calls it. */
  tick(): void {
    const now = this.clock.now();
    for (const session of this.sessions.keys()) for (const kind of ALL_KINDS) this.endMinute(session, kind, now);
  }

  /** Forgets every session but those in `present`: their files are gone. */
  keepOnly(present: ReadonlySet<string>): void {
    for (const session of this.sessions.keys()) if (!present.has(session)) this.forget(session);
  }

  forget(session: string): void {
    if (!this.sessions.has(session)) return;
    for (const kind of ALL_KINDS) this.printDropped(session, kind);
    this.sessions.delete(session);
  }

  /** The process ends: prints every count that is left. */
  end(): void {
    this.keepOnly(new Set());
  }

  /** How many lines of a kind are remembered for a session. */
  remembered(session: string, kind: Kind = "refusals"): number {
    return this.sessions.get(session)?.kinds[kind].remembered.size ?? 0;
  }

  private of(session: string): SessionLog {
    let log = this.sessions.get(session);
    if (log === undefined) {
      log = { kinds: { refusals: newKind(), uses: newKind(), misuses: newKind() } };
      this.sessions.set(session, log);
    }
    return log;
  }

  /** Prints a line, unless the same one was printed a short while ago. */
  private once(session: string, kind: Kind, text: string): void {
    const { remembered } = this.of(session).kinds[kind];
    const now = this.clock.now();
    const printedAt = remembered.get(text);
    if (printedAt !== undefined && now - printedAt < KINDS[kind].repeatMs) return;
    if (!this.limited(session, kind, now, text)) return;
    // Deleted first, so that it moves to the end, among the newest.
    remembered.delete(text);
    if (remembered.size >= MAX_REMEMBERED) remembered.delete(remembered.keys().next().value!);
    remembered.set(text, now);
  }

  /** Prints a line that a worker can cause, or counts it once the minute's lines of its kind are used up. */
  private limited(session: string, kind: Kind, now: number, text: string): boolean {
    this.endMinute(session, kind, now);
    const log = this.of(session).kinds[kind];
    if (log.printed >= LINES_A_MINUTE) {
      log.dropped++;
      return false;
    }
    log.minuteFrom ??= now;
    log.printed++;
    this.event(text, session);
    return true;
  }

  private endMinute(session: string, kind: Kind, now: number): void {
    const log = this.of(session).kinds[kind];
    if (log.minuteFrom === undefined) return;
    const passed = now - log.minuteFrom;
    // Below 0 the clock was set back; the limit would otherwise last until it caught up.
    if (passed >= 0 && passed < MINUTE_MS) return;
    this.printDropped(session, kind);
    log.minuteFrom = undefined;
    log.printed = 0;
  }

  private printDropped(session: string, kind: Kind): void {
    const log = this.of(session).kinds[kind];
    if (log.dropped > 0) this.event(`${log.dropped} more ${KINDS[kind].called} in a minute, not printed`, session);
    log.dropped = 0;
  }
}
