/**
 * The mark on a ticket that `klyro ticket add` opens on a track Klyro
 * published from a draft (SPEC "After publishing"): it says at the top of the
 * issue that the owner did not approve it. Klyro's own record says whether the
 * track was published, never a marker in an issue, and nothing reads this
 * mark to decide anything.
 */
import type { EventBus } from "../events/bus.js";
import { inSession } from "../owner-only.js";
import type { Env } from "../paths.js";
import { Refusal } from "../refusal.js";
import { formatTicketRef, parseTicketRef, sameTicket, type TicketRef } from "../refs.js";
import { safeText } from "../text.js";
import type { DraftStore, PublishedTrack, PublishedTracks } from "./store.js";
import { type UnreadDrafts, unreadOutcome } from "./unread-drafts.js";

export interface AddedTicketSources {
  readonly store: Pick<DraftStore, "publishedTracks">;
  readonly events: Pick<EventBus, "read">;
}

export interface AddedTicket {
  /** The issue's body: the one given, with the mark before it on a published track. */
  readonly body: string;
  /** What the command says beside the new ticket: that it was marked, or what Klyro could not check. */
  readonly note?: string;
}

/** The body of a ticket to add to `track`. It throws a `Refusal` when no ticket may be added now; it holds no text of a draft. */
export async function addedTicket(track: TicketRef, body: string, env: Env, { store, events }: AddedTicketSources): Promise<AddedTicket> {
  const name = formatTicketRef(track);
  const { tracks, ...unread } = await readTracks(store);
  const published = tracks.find(({ parent }) => sameTicket(parseTicketRef(parent.key), track));
  if (published !== undefined) {
    const { draft, state, revision } = published;
    if (state !== "published" && state !== "abandoned") {
      throw new Refusal(`publishing draft ${draft} as ${name} is not finished, so no ticket was added; finish \`klyro draft publish ${draft}\` first`);
    }
    return { body: `${addedMark(published, authorOf(track, env))}\n\n${body}`, note: `It is marked as added after the owner approved draft ${draft}, revision ${revision}.` };
  }
  const outcome = await unreadOutcome(unread, () => events.read(track));
  if (outcome.kind === "all-read") return { body };
  const problems = outcome.problems.map(safeText).join("; ");
  switch (outcome.kind) {
    case "not-named":
      return { body, note: `Klyro could not read every draft, so it could not check whether one of these published ${name}, and the ticket has no mark: ${problems}` };
    case "published":
      throw new Refusal(`Klyro cannot tell which approved plan ${name} was published from, so no ticket was added: ${problems}. Add it once that can be read again`);
    case "no-log":
      throw new Refusal(`Klyro cannot tell whether ${name} was published from a draft, so no ticket was added: ${problems}. The track's event log could not be read either (${safeText(messageOf(outcome.error))})`);
  }
}

async function readTracks(store: AddedTicketSources["store"]): Promise<PublishedTracks & UnreadDrafts> {
  try {
    return await store.publishedTracks();
  } catch (error) {
    return { tracks: [], problems: [], failure: `the drafts could not be read: ${messageOf(error)}` };
  }
}

/** The mark: a marker on the first line, and one sentence. */
function addedMark({ draft, revision }: PublishedTrack, author: string): string {
  return `<!-- klyro:added ${draft} -->\n\n${author} added this ticket after the owner approved draft \`${draft}\`, revision ${revision}. It is not part of what the owner approved.`;
}

/** Who runs the command, by the session's own environment. Information, not a boundary. */
function authorOf(track: TicketRef, env: Env): string {
  if (!inSession(env)) return "The owner";
  return env.KLYRO_ROLE === "manager" && names(env.KLYRO_REF, track) ? "The track's manager" : "Another Klyro session";
}

function names(text: string | undefined, track: TicketRef): boolean {
  try {
    return text !== undefined && sameTicket(parseTicketRef(text), track);
  } catch {
    return false;
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
