import { type MisuseEntry, misusePairs, type MisusePlace, PLACE_WORDS, readMisuses } from "../egress/misuse.js";
import { errorCode } from "../egress/serve-log.js";
import type { NewEvent } from "../events/bus.js";
import { formatTicketRef, type TicketRef, ticketIdentity } from "../refs.js";

/**
 * The `secret-misuse` events (SPEC.md "Injection", "Misuse"): what the clerk
 * tells a track's manager of the record the egress proxy keeps. Local files
 * only. A worker decides how often it misuses a placeholder, so an entry gives
 * at most five events, and no text of a request is in one.
 */

/** Starts a key in `sent` for each secret and place of an entry that an event named, while the entry is there. */
export const MISUSE_TOLD_KEY = "secret-misuse:";
const MAX_EVENTS = 5;

export interface MisusePass {
  readonly stateDir: string;
  /** The registered tracks, paused ones too. */
  readonly tracks: readonly TicketRef[];
  readonly sessions: ReadonlyArray<{ readonly record: { readonly name: string; readonly ref: string } }>;
  readonly now: number;
  readonly note: (line: string) => void;
}

/** The events now due, by the track whose manager gets them. Renews this step's keys in `sent` while their entry is there, and is what removes them: the clerk's 30 days do not. */
export async function misuseEvents(sent: Record<string, number>, { stateDir, tracks, sessions, now, note }: MisusePass): Promise<Map<string, NewEvent[]>> {
  const due = new Map<string, NewEvent[]>();
  const told = Object.keys(sent).filter((key) => key.startsWith(MISUSE_TOLD_KEY));
  let entries: MisuseEntry[];
  try {
    entries = await readMisuses(stateDir);
  } catch (error) {
    note(`misuse.json could not be read (${errorCode(error)}); no secret-misuse event is sent until it can`);
    for (const key of told) sent[key] = now;
    return due;
  }
  const names = new Map(tracks.map((ref) => [ticketIdentity(ref), formatTicketRef(ref)]));
  const tickets = new Map(sessions.map(({ record }) => [record.name, record.ref]));
  const present = new Set(entries.flatMap((entry) => misusePairs(entry).map(({ secret, place }) => pairKey(entry, secret, place))));
  for (const key of told) {
    if (present.has(key)) sent[key] = now;
    else delete sent[key];
  }
  for (const entry of entries) {
    const track = names.get(entry.track);
    if (track === undefined) continue;
    const ticket = tickets.get(entry.session);
    for (const { secret, place } of untold(entry, sent)) {
      sent[pairKey(entry, secret, place)] = now;
      due.set(track, [...(due.get(track) ?? []), { type: "secret-misuse", ...(ticket === undefined ? {} : { ticket }), session: entry.session, detail: detail(entry, secret, place) }]);
    }
  }
  return due;
}

const pairKey = ({ session, first }: MisuseEntry, secret: string, place: MisusePlace): string => `${MISUSE_TOLD_KEY}${session}:${first}:${secret}:${place}`;

/** The secrets and places that get an event now: the most serious one first, and after it only `host` and `plain`. */
function untold(entry: MisuseEntry, sent: Readonly<Record<string, number>>): Array<{ secret: string; place: MisusePlace }> {
  const pairs = misusePairs(entry);
  const isTold = ({ secret, place }: (typeof pairs)[number]): boolean => sent[pairKey(entry, secret, place)] !== undefined;
  const told = pairs.filter(isTold).length;
  const first = told > 0 ? undefined : (pairs.find((p) => p.place === "host") ?? pairs.find((p) => p.place === "plain") ?? pairs[0]);
  const further = pairs.filter((p) => p !== first && (p.place === "host" || p.place === "plain") && !isTold(p));
  return [...(first === undefined ? [] : [first]), ...further].slice(0, Math.max(0, MAX_EVENTS - told));
}

function detail({ session, secrets }: MisuseEntry, secret: string, place: MisusePlace): string {
  const others = secrets.length - 1;
  const more = others > 0 ? ` The record names ${others} more ${others === 1 ? "secret" : "secrets"}.` : "";
  return `${session} used the placeholder of the secret ${secret} ${PLACE_WORDS[place]}. Klyro's egress proxy stopped the request.${more}`;
}
