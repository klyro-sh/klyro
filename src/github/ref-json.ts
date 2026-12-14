/**
 * Refs in JSON as Klyro has always written them for GitHub: `{ owner, repo,
 * number }`. The track cache keeps a track in this shape, and the CLI prints
 * it, so neither changes now that the model holds TicketRef and ChangeRef.
 * Nothing here checks a name or a number: a cache file is read back as
 * before, with only a cast.
 */
import type { ChangeRef, TicketRef } from "../refs.js";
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

function isGitHubRef(value: unknown): value is TicketRef | ChangeRef {
  if (typeof value !== "object" || value === null) return false;
  const ref = value as Record<string, unknown>;
  return (ref.kind === "ticket" || ref.kind === "change") && ref.provider === "github" && typeof ref.key === "string";
}

/** A `JSON.stringify` replacer that prints each GitHub ref as its parts, as Klyro printed refs before. */
export function refsAsJson(_key: string, value: unknown): unknown {
  return isGitHubRef(value) ? githubParts(value) : value;
}
