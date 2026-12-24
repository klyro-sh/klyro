/**
 * Refs in JSON as Klyro has always written them for GitHub: `{ owner, repo,
 * number }`. The track cache keeps a track in this shape, and the CLI prints
 * it, so neither changes now that the model holds TicketRef and ChangeRef.
 * trackFromJson checks no name or number: a cache file is read back as
 * before, with only a cast. ticketTitlesFromJson checks what it reads.
 */
import { z } from "zod";
import { type ChangeRef, formatTicketRef, type TicketRef } from "../refs.js";
import type { Blocker, Ticket, Track } from "../tickets/model.js";
import { type GitHubRefParts, githubParts, ticketFromParts } from "./refs.js";

type BlockerJson = Omit<Blocker, "ref"> & { readonly ref: GitHubRefParts };
type TicketJson = Omit<Ticket, "ref" | "blockedBy"> & { readonly ref: GitHubRefParts; readonly blockedBy: readonly BlockerJson[] };

/** A track with every ref as GitHub's parts: the shape the track cache keeps. */
export type TrackJson = Omit<Track, "ref" | "tickets"> & { readonly ref: GitHubRefParts; readonly tickets: readonly TicketJson[] };

// Each ref is replaced by spreading the object, so the keys keep their order.

export function trackToJson(track: Track): TrackJson {
  return {
    ...track,
    ref: githubParts(track.ref),
    tickets: track.tickets.map((ticket) => ({
      ...ticket,
      ref: githubParts(ticket.ref),
      blockedBy: ticket.blockedBy.map((blocker) => ({ ...blocker, ref: githubParts(blocker.ref) })),
    })),
  };
}

export function trackFromJson(json: TrackJson): Track {
  return {
    ...json,
    ref: ticketFromParts(json.ref),
    tickets: json.tickets.map((ticket) => ({
      ...ticket,
      ref: ticketFromParts(ticket.ref),
      blockedBy: ticket.blockedBy.map((blocker) => ({ ...blocker, ref: ticketFromParts(blocker.ref) })),
    })),
  };
}

const titledTickets = z.object({ tickets: z.array(z.unknown()) });
const titledTicket = z.object({
  ref: z.object({ owner: z.string().min(1), repo: z.string().min(1), number: z.int().positive() }),
  title: z.string(),
});

/** The titles of a kept track's tickets, by lowercase ref. A ticket that does not parse costs only its own title. */
export function ticketTitlesFromJson(json: unknown): ReadonlyMap<string, string> {
  const titles = new Map<string, string>();
  const kept = titledTickets.safeParse(json);
  for (const value of kept.success ? kept.data.tickets : []) {
    const ticket = titledTicket.safeParse(value);
    if (ticket.success) titles.set(formatTicketRef(ticketFromParts(ticket.data.ref)).toLowerCase(), ticket.data.title);
  }
  return titles;
}

function isGitHubRef(value: unknown): value is TicketRef | ChangeRef {
  if (typeof value !== "object" || value === null) return false;
  const ref = value as Record<string, unknown>;
  return (ref.kind === "ticket" || ref.kind === "change") && ref.provider === "github" && typeof ref.key === "string";
}

/** One ticket's ref as JSON, as `refsAsJson` prints it: GitHub's parts, or `{ kind, provider, key }` for a ticket another tracker holds. */
export function ticketRefJson(ref: TicketRef): GitHubRefParts | TicketRef {
  return ref.provider === "github" ? githubParts(ref) : ref;
}

/** A `JSON.stringify` replacer that prints each GitHub ref as its parts, as Klyro printed refs before. Another provider's ref stays `{ kind, provider, key }`. */
export function refsAsJson(_key: string, value: unknown): unknown {
  return isGitHubRef(value) ? githubParts(value) : value;
}
