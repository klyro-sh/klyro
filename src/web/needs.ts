import { type Decision, isTriageQuestion } from "../decisions/model.js";
import { LATER_HOSTS, type MisuseEntry, misusePairs, misusePairText, misuseSeen, RECORD_UNREADABLE } from "../egress/misuse.js";
import { editText } from "../drafts/section-edits.js";
import type { SectionEdit } from "../drafts/store.js";
import type { Notice } from "../identity/notices.js";
import { isAnyClerkMergeQuestion } from "../pipeline/merge-hold.js";
import { MAIN_FAILURE, mainFailureKey } from "../pipeline/main-failure.js";
import { OWNER_APPROVAL } from "../pipeline/owner-merge.js";
import type { Escalation } from "../pipeline/state.js";
import type { DueRelease } from "../release-reminder.js";
import { type ChangeRef, changeUrl, formatChangeRef, formatTicketRef, parseChangeRef, parseTicketRef, ticketRepo, type TicketRef, ticketUrl } from "../refs.js";
import { shown } from "../shown.js";
import { safeText } from "../text.js";
import type { NamedTrack } from "../tracks/names.js";
import { triageStuckKey } from "../triage-trouble.js";
import { duration, type NeedItem, type SessionRow, TICKET_STATUSES, type TrackBoard } from "./shared.js";
import type { OwnerAction } from "./shared-actions.js";

/**
 * What each "Needs you" item is called: its id, label and title, and the track,
 * ticket and start it is about (SPEC "Web UI", Inbox). A title is a decision's
 * question or the fixed words here with a ticket's title, a track's name or a
 * check's name in them; it never holds an error, a path or a screen's text,
 * which stay in the item's `text`. No model is called.
 */
export type NeedAbout = Required<Pick<NeedItem, "id" | "label" | "title">> & Pick<NeedItem, "track" | "ticket" | "since">;

/** An item as the Now view makes it: `NeedItem` with what it always sets. */
export type NeedDraft = NeedItem & NeedAbout;

/** Something named in a title, with the item's own field for it. */
interface Named {
  readonly name: string;
  readonly field: Pick<NeedItem, "track" | "ticket">;
}

const STALLED_LABELS: Readonly<Record<string, string>> = { worker: "Stalled worker", manager: "Stalled manager", triage: "Stalled triage" };

/** Names the items of one answer from the tracks' names and the boards' ticket titles. */
export class NeedNames {
  private readonly tracks = new Map<string, NamedTrack>();
  private readonly titles = new Map<string, string>();

  constructor(tracks: readonly NamedTrack[], boards: readonly TrackBoard[]) {
    for (const track of tracks) this.tracks.set(formatTicketRef(track.entry.ref).toLowerCase(), track);
    for (const board of boards) {
      for (const status of TICKET_STATUSES) for (const t of board.columns[status]) this.titles.set(t.ref.toLowerCase(), t.title);
    }
  }

  /** The ticket's title as a board has it, unescaped; undefined when none has one. */
  titleOf(ref: string): string | undefined {
    const title = this.titles.get(ref.toLowerCase());
    return title !== "" ? title : undefined;
  }

  /** A decision, by what it asks for; one about a pull request of the triage is on no track. Its question is not cut: it holds 300 characters at most. */
  decision(d: Decision): NeedAbout {
    const { id, question, track, ticket, trust, repoTrust } = d.posted;
    const label = isAnyClerkMergeQuestion(d) ? "Merge" : trust !== undefined || repoTrust !== undefined ? "Folder trust" : "Decision";
    return { id, label, title: safeText(question), ...(isTriageQuestion(d) ? {} : this.track(track).field), ...(ticket !== undefined ? this.ticket(ticket).field : {}), since: d.postedAt };
  }

  /** The one item for every session that stopped on a login problem; it began with the first of them. */
  signIn(rows: readonly SessionRow[]): NeedAbout {
    const times = rows.flatMap((row) => (row.activity?.since !== undefined ? [Date.parse(row.activity.since)] : []));
    return { id: "sign-in:sessions", label: "Sign-in", title: "Sign in again?", ...(times.length > 0 ? sinceField(Math.min(...times)) : {}) };
  }

  /** An accept of a held finding the clerk could not finish. */
  finding(e: Escalation, pull: ChangeRef | undefined): NeedAbout {
    const { subject, ticket, fields } = this.raised(e, pull);
    return { id: `finding:${subject}`, label: "Finding", title: `Klyro could not accept a finding on ${ticket}`, ...fields, ...sinceField(e.since) };
  }

  /** A merge question the inbox refused. It has no start: the clerk writes the entry again on each run. */
  failedQuestion(e: Escalation, pull: ChangeRef | undefined): NeedAbout {
    const { subject, ticket, fields } = this.raised(e, pull);
    return { id: `merge-question:${subject}`, label: "Merge", title: `Klyro could not ask you to merge ${ticket}`, ...fields };
  }

  /** A pull request of the triage that stands still, or, with no pull request, the clerk's record of them. */
  stuckTriage(e: Escalation, pull: ChangeRef | undefined): NeedAbout {
    const pr = pull === undefined ? undefined : formatChangeRef(pull);
    return {
      id: triageStuckKey(pull),
      label: "Triage",
      title: pr === undefined ? "Klyro cannot watch the triage's pull requests" : `The triage is stuck on ${shown(shortRef(pr))}`,
      ...sinceField(e.since),
    };
  }

  /** An issue about a failure on `main` that nobody works on, or that names a new cause the triage is told no more of. */
  mainFailure(e: Escalation, issue: TicketRef | undefined): NeedAbout {
    const repo = issue === undefined ? undefined : ticketRepo(issue);
    return {
      id: issue === undefined ? MAIN_FAILURE : mainFailureKey(issue),
      label: "Failure on main",
      title: `A failure on main needs you${repo === undefined ? "" : ` in ${shown(repo)}`}`,
      ...sinceField(e.since),
    };
  }

  /** A pull request that waits for nothing but the owner's own merge on GitHub, or for an approval GitHub asks for first. */
  ownerMerge(e: Escalation, pull: ChangeRef | undefined): NeedAbout {
    const { subject, ticket, fields } = this.raised(e, pull);
    const title = e.state === OWNER_APPROVAL ? `Get an approval for ${ticket}?` : `Merge ${ticket} on GitHub?`;
    return { id: `owner-merge:${subject}`, label: "Merge", title, ...fields, ...sinceField(e.since) };
  }

  /** A stuck or stalled session. `track` is the one the clerk recorded, for a worker whose own record names none. */
  stalled(row: SessionRow, since: number | string | undefined, track?: string): NeedAbout {
    const { whose, fields } = this.session(row, track);
    return { id: `session:${row.name}`, label: STALLED_LABELS[row.role] ?? "Stalled session", title: `Get ${whose} going again?`, ...fields, ...sinceField(since) };
  }

  /** A session at its folder-trust prompt. */
  trust(row: SessionRow): NeedAbout {
    const { whose, fields } = this.session(row);
    return { id: `trust:${row.name}`, label: "Folder trust", title: `Trust the folder of ${whose}?`, ...fields, ...sinceField(row.activity?.since) };
  }

  /** The misused secrets of one session. `track` is the registered one of the entry, `row` the session while it is listed. */
  misuse({ session, first }: MisuseEntry, track: string | undefined, row: SessionRow | undefined): NeedAbout {
    const listed = row === undefined ? undefined : this.session(row);
    return {
      id: `misuse:${session}`,
      label: "Secret misuse",
      title: `Did ${listed?.whose ?? shown(session)} misuse a secret?`,
      ...(track !== undefined ? this.track(track).field : {}),
      ...(row?.role === "worker" && listed?.fields.ticket !== undefined ? { ticket: listed.fields.ticket } : {}),
      ...sinceField(first),
    };
  }

  /** clerk.json that cannot be read. */
  clerkRecord(): NeedAbout {
    return { id: "clerk:record", label: "Klyro", title: "Klyro cannot read the clerk's record" };
  }

  /** holds.json that cannot be read. */
  holdNotes(): NeedAbout {
    return { id: "clerk:holds", label: "Klyro", title: "Klyro cannot read why tickets are on hold" };
  }

  /** A track that could not be read. */
  unreadTrack(ref: string): NeedAbout {
    const track = this.track(ref);
    return { id: `track:${ref.toLowerCase()}`, label: "Track", title: `Klyro cannot read ${track.name}`, ...track.field };
  }

  /** A held ticket that waits for the owner's merge approval. */
  held(ref: string, track: string): NeedAbout {
    const ticket = this.ticket(ref);
    return { id: `held:${ref.toLowerCase()}`, label: "Merge", title: `Merge ${ticket.name}?`, ...this.track(track).field, ...ticket.field };
  }

  /** A ticket whose status labels do not say one status. */
  brokenTicket(ref: string, track: string): NeedAbout {
    const ticket = this.ticket(ref);
    return { id: `ticket:${ref.toLowerCase()}`, label: "Ticket", title: `Fix the status of ${ticket.name}?`, ...this.track(track).field, ...ticket.field };
  }

  /** A setup check. */
  check(name: string): NeedAbout {
    return { id: `check:${name}`, label: "Setup check", title: `Fix the setup check "${shown(name)}"?` };
  }

  /** A manager's check; `since` is given when the manager's activity is why it warns. */
  manager(ref: TicketRef, since: string | undefined): NeedAbout {
    const text = formatTicketRef(ref);
    const track = this.track(text);
    return { id: `manager:${text.toLowerCase()}`, label: "Manager", title: `Look at the manager of ${track.name}?`, ...track.field, ...sinceField(since) };
  }

  /** What a clerk's entry is about: its PR for the id, else its track, and its ticket for the title, else "a ticket on" its track. */
  private raised(e: Escalation, pull: ChangeRef | undefined): { subject: string; ticket: string; fields: Pick<NeedItem, "track" | "ticket"> } {
    const track = this.track(e.track);
    const ticket = e.ticket !== undefined ? this.ticket(e.ticket) : undefined;
    const known = ticket?.field.ticket !== undefined;
    return {
      subject: (pull !== undefined ? formatChangeRef(pull) : (canonical(e.track) ?? e.track)).toLowerCase(),
      ticket: known ? ticket.name : `a ticket on ${track.name}`,
      fields: { ...track.field, ...(known ? ticket.field : {}) },
    };
  }

  /** A session by its role: "the worker on <ticket>", "the manager of <track>" or "the daily triage". */
  private session(row: SessionRow, track?: string): { whose: string; fields: Pick<NeedItem, "track" | "ticket"> } {
    if (row.role === "triage") return { whose: "the daily triage", fields: {} };
    if (row.role === "manager") {
      const own = this.track(row.ref);
      return { whose: `the manager of ${own.name}`, fields: own.field };
    }
    const ticket = this.ticket(row.ref);
    const on = track ?? row.track;
    return { whose: `the worker on ${ticket.name}`, fields: { ...(on !== undefined ? this.track(on).field : {}), ...ticket.field } };
  }

  /** A track by its short name, with its ref as the field; one that is not registered by its ref, with no field. */
  private track(text: string): Named {
    const ref = canonical(text);
    const known = ref === undefined ? undefined : this.tracks.get(ref.toLowerCase());
    return known !== undefined ? { name: shown(known.name), field: { track: formatTicketRef(known.entry.ref) } } : { name: shown(ref ?? text), field: {} };
  }

  /** A ticket by its title on the board, else its ref; one whose ref does not parse has no field. */
  private ticket(text: string): Named {
    const ref = canonical(text);
    if (ref === undefined) return { name: shown(text), field: {} };
    return { name: shown(this.titleOf(ref) ?? ref), field: { ticket: ref } };
  }
}

/**
 * The item for a new device or client. It names it by the start of its id alone: the mobile app
 * reads it, and a client chose its own name, which Settings > Access shows.
 */
export function noticeNeed({ id, about, page, since }: Notice): NeedDraft {
  const short = id.slice(id.indexOf(":") + 1).slice(0, 8);
  const where = page === "localhost" ? "on the localhost page" : "on the Tailscale page";
  const revoke = "If it was not you, revoke it in Settings > Access.";
  const named =
    about === "device"
      ? { label: "New device", title: "Did you sign in on a new browser?", text: `A browser was added ${where} (device ${short}). ${revoke}` }
      : { label: "New client", title: about === "app" ? "Did you approve the mobile app?" : "Did you approve a new MCP client?", text: `It was approved ${where} (client ${short}). ${revoke}` };
  return { kind: "access", id, ...named, since, link: "/settings?section=access", actions: [{ id: "settle-notice", label: "It was me", notice: id }], related: [] };
}

/** The item that a release is due. Its text holds fixed words, numbers and short commit ids only; the texts of changelog entries are in `release` alone. */
export function releaseNeed({ repo, commit, since, text, release, pull }: DueRelease): NeedDraft {
  const change = pull === undefined ? undefined : parseChangeRef(`${repo}#${pull}`);
  return {
    kind: "release",
    id: `release:${repo.toLowerCase()}`,
    label: "Release",
    title: "Time to cut a release?",
    text,
    since,
    link: "/system?tab=updates",
    actions: [{ id: "release-not-now", label: "Not now", commit }],
    related: change !== undefined ? [{ kind: "change", label: formatChangeRef(change), href: changeUrl(change) }] : [],
    ...(release !== undefined ? { release } : {}),
  };
}

/** Pairs with another place than `host` and `plain` an item names at most; the rest are counted. */
const OTHER_PAIRS_SHOWN = 5;

/**
 * What the item about a session's misused secrets says. A worker chose the
 * counts, the places and, under a `*.` host, the hosts, so every pair with a
 * serious place is named: none can hide behind harmless ones. It does not say
 * that no value was sent, which the proxy cannot know.
 */
export function misuseText(entry: MisuseEntry, now: number): string {
  const pairs = misusePairs(entry);
  const others = pairs.filter(({ place }) => place !== "host" && place !== "plain");
  const named = [...pairs.filter(({ place }) => place === "host"), ...pairs.filter(({ place }) => place === "plain"), ...others.slice(0, OTHER_PAIRS_SHOWN)];
  const more = others.length - OTHER_PAIRS_SHOWN;
  const count = pairs.reduce((sum, pair) => sum + pair.count, 0);
  const stopped = count === 1 ? "1 request" : `${count} requests, the last one`;
  return [
    `Klyro's egress proxy stopped ${stopped} ${duration(now - Date.parse(entry.last))} ago, for a secret's placeholder where it may not stand: ${named.map(misusePairText).join("; ")}${more > 0 ? `; and ${more} more` : ""}.`,
    ...(named.some((pair) => pair.count > 1) ? [LATER_HOSTS] : []),
  ].join(" ");
}

/** The button that settles what the item shows. */
export function settleMisuseAction(entry: MisuseEntry): OwnerAction {
  return { id: "settle-misuse", label: "Settle", session: entry.session, seen: misuseSeen(entry) };
}

/** The item for a record of misused secrets that cannot be read. */
export function misuseRecordNeed(): NeedDraft {
  return { kind: "health", id: "misuse:record", label: "Klyro", title: "Klyro cannot read the record of misused secrets", text: RECORD_UNREADABLE, related: [] };
}

/** The item for a recorded edit of an approved section. It names the ticket by its ref alone: its title is a text of the ticket, which could pose as Klyro's words. */
export function sectionEditNeed(edit: SectionEdit): NeedDraft {
  const { draft, number, key, at } = edit;
  const url = ticketUrl(parseTicketRef(key));
  return {
    kind: "ticket",
    id: `section-edit:${draft}:${number}`,
    label: "Section edit",
    title: `Did you make the changes to the approved section of ${key}?`,
    text: editText(edit),
    ticket: key,
    since: at,
    link: url,
    actions: [{ id: "settle-section-edit", label: "Settle", issue: key, draft, number }],
    related: [{ kind: "ticket", label: key, href: url }],
  };
}

const EDITS_HIDDEN = "Edits of approved sections made with your login do not show here until it can.";

/** The item for a draft whose edits cannot be read. It holds no path: `klyro draft changes` names the file. */
export function unreadDraftNeed(draft: string): NeedDraft {
  return { kind: "health", id: `draft:${draft}`, label: "Klyro", title: `Klyro cannot read draft ${draft}`, text: `Its record (draft.json or sections.json) could not be read. ${EDITS_HIDDEN}`, command: "klyro draft changes", related: [] };
}

/** The item for a folder of drafts that cannot be read. */
export function unreadDraftsNeed(): NeedDraft {
  return { kind: "health", id: "drafts:folder", label: "Klyro", title: "Klyro cannot read the drafts of tracks", text: `The folder of the drafts in Klyro's state could not be read. ${EDITS_HIDDEN}`, command: "klyro draft changes", related: [] };
}

/** The items with `~2`, `~3` and so on after an id an earlier item has, in the order they were made. Such an id can pass to the next item when an earlier one goes away. */
export function uniqueIds(items: readonly NeedDraft[]): NeedDraft[] {
  const used = new Set<string>();
  return items.map((item) => {
    let id = item.id;
    for (let n = 2; used.has(id); n += 1) id = `${item.id}~${n}`;
    used.add(id);
    return id === item.id ? item : { ...item, id };
  });
}

/** A ref without its owner: `klyro-sh/klyro#221` reads `klyro#221`. */
export function shortRef(ref: string): string {
  return ref.slice(ref.indexOf("/") + 1);
}

/** The ref as Klyro writes it, or undefined when the text is none. */
function canonical(text: string): string | undefined {
  try {
    return formatTicketRef(parseTicketRef(text));
  } catch {
    return undefined;
  }
}

/** `since` as an ISO time, left out when it is not known or no time a date can hold. */
function sinceField(since: number | string | undefined): Pick<NeedItem, "since"> {
  if (since === undefined) return {};
  const at = new Date(since);
  return Number.isNaN(at.getTime()) ? {} : { since: at.toISOString() };
}
