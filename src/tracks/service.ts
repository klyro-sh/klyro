import { createHash } from "node:crypto";
import { readByProvider } from "../batch.js";
import type { Clock } from "../clock.js";
import { approvedSection, sameSection } from "../drafts/issue-text.js";
import { type Brief, BriefMarkerError, briefHash, extractBrief, parseBrief, RESULT_MARKER, renderBrief, withBrief } from "../tickets/brief.js";
import { type BriefSecretsCheck, NO_CHECK_PROBLEM, NO_TRACK_PROBLEM, secretsRefusal, TRACK_UNREAD_PROBLEM } from "../tickets/brief-secrets.js";
import type { ReviewRecord } from "../tickets/review.js";
import { isTicketStatus, STATUSES } from "../tickets/status.js";
import type { ReadCache, ReadResult } from "../tracker/tracker.js";
import type { Track } from "../tickets/model.js";
import { formatTicketRef, ticketRepo, ticketIdentity, type TicketRef } from "../refs.js";
import { ticketTitlesFromJson, trackFromJson, type TrackJson, trackToJson } from "../github/ref-json.js";
import { parseRepo } from "../github/refs.js";
import { WORKFLOW_BOT } from "../github/workflow-bot.js";
import type { TicketStatus } from "../tickets/status.js";
import { isFailureReport } from "./failure-report.js";
import type { RemoveOptions, TrackEntry, TrackRegistry } from "./registry.js";
import { InvalidRequest, Refusal } from "../refusal.js";
import { isUrgent } from "../tracker/marks.js";
import { traitsFor } from "../tracker/traits.js";
import { trackerFor, type Trackers } from "../tracker/registry.js";
import type { FollowUpOptions, ListedTicket, OpenedFollowUp, SetStatusOptions, TicketBrief, TicketConversation, TicketWithParent, Tracker } from "../tracker/tracker.js";

export interface TrackServiceDeps {
  readonly trackers: Trackers;
  readonly registry: TrackRegistry;
  /**
   * Reads go through this cache: it keeps the last good copy of each track
   * and serves it while GitHub's GraphQL limit is used up.
   */
  readonly cache: ReadCache;
  readonly clock: Clock;
  /** Whether a worker would get the secrets a brief names; asked only for a brief that names some, whose ticket cannot be ready without it. */
  readonly briefSecrets?: BriefSecretsCheck;
}

export interface TrackView {
  readonly entry?: TrackEntry;
  readonly track: Track;
  /** False when GitHub was rate limited and this is the last good copy. */
  readonly fresh: boolean;
}

/** A ticket's brief as `readBrief` gives it; `text` is absent when the ticket has none. */
export interface BriefRead {
  readonly text?: string;
  readonly brief?: Brief;
  readonly problem?: string;
  readonly review?: BriefReview;
  readonly status: TicketStatus;
  readonly editedByOther?: true;
}

/** What `setPriority` found and did. */
export interface PriorityChange {
  /** False when the ticket already was as asked, and nothing was written. */
  readonly changed: boolean;
  /** The registered track the ticket is on. */
  readonly track: TicketRef;
  /** The ticket's open blockers. */
  readonly openBlockers: readonly TicketRef[];
  /** Blockers the tracker counts but Klyro cannot read. */
  readonly blockersUnread: number;
}

/** Where a ticket on no track goes: the repo and tracker of a ticket, or a repo of the default tracker, GitHub, where no ticket is known yet. */
export type TicketHome = TicketRef | { readonly owner: string; readonly repo: string };

/** Tracks and tickets, read from GitHub and written back as labels. */
export class TrackService {
  constructor(private readonly deps: TrackServiceDeps) {}

  private tracker(ref: TicketRef): Tracker {
    return trackerFor(this.deps.trackers, ref);
  }

  private home(at: TicketHome): { tracker: Tracker; repo: { owner: string; repo: string } } {
    return "provider" in at ? { tracker: this.tracker(at), repo: parseRepo(ticketRepo(at)) } : { tracker: this.deps.trackers.github, repo: at };
  }

  /** Reads a track from GitHub, or its last good copy while rate limited. */
  async read(ref: TicketRef): Promise<TrackView> {
    if (!traitsFor(ref.provider).cachesTracks) {
      const track = await this.tracker(ref).readTrack(ref, () => this.deps.clock.now());
      const entry = await this.deps.registry.get(ref);
      return { track, fresh: true, ...(entry ? { entry } : {}) };
    }
    const result: ReadResult<TrackJson> = await this.deps.cache.search(trackKey(ref), async () =>
      trackToJson(await this.tracker(ref).readTrack(ref, () => this.deps.clock.now())),
    );
    const entry = await this.deps.registry.get(ref);
    return { track: trackFromJson(result.value), fresh: result.fresh, ...(entry ? { entry } : {}) };
  }

  /** Reads every registered track. One that fails is reported, not fatal. */
  async readAll(): Promise<Array<{ entry: TrackEntry; view?: TrackView; error?: Error }>> {
    const results = [];
    for (const entry of await this.deps.registry.list()) {
      try {
        results.push({ entry, view: await this.read(entry.ref) });
      } catch (error) {
        results.push({ entry, error: error as Error });
      }
    }
    return results;
  }

  /**
   * Starts running a parent issue as a track: checks it exists, labels it
   * with the track label, and registers it here.
   */
  async add(ref: TicketRef): Promise<{ view: TrackView; added: boolean }> {
    const track = await this.tracker(ref).readTrack(ref, () => this.deps.clock.now());
    if (track.closed) throw new Refusal(`${formatTicketRef(ref)} is closed; reopen it to run it as a track`);
    if (!track.labelled) await this.tracker(ref).markTrack(ref);
    const added = await this.deps.registry.add(ref, new Date(this.deps.clock.now()));
    return { view: await this.read(ref), added };
  }

  /**
   * Stops running a track here and removes its track label. Tickets
   * are left as they are. The label goes first: if that fails, the track stays
   * registered, so running remove again retries it. `keepOwnGates` is checked
   * before GitHub is asked, and again under the registry's lock; a refusal
   * there puts the label back.
   */
  async remove(ref: TicketRef, options: RemoveOptions = {}): Promise<boolean> {
    if (options.keepOwnGates === true) await this.deps.registry.checkOwnGates(ref);
    await this.tracker(ref).unmarkTrack(ref);
    try {
      return await this.deps.registry.remove(ref, options);
    } catch (error) {
      // Best effort: the owner needs the refusal, and `klyro track add` puts the label back too.
      if (error instanceof Refusal) await this.tracker(ref).markTrack(ref).catch(() => {});
      throw error;
    }
  }

  /**
   * Adds a new ticket to a track that runs here: an issue in `repo` (the
   * track's own by default) with the given title and body, as a sub-issue of
   * the track, labelled new. Briefing and readying it stay the manager's.
   */
  async addTicket(track: TicketRef, title: string, body: string, repo: { owner: string; repo: string } = parseRepo(ticketRepo(track))): Promise<TicketRef> {
    if ((await this.deps.registry.get(track)) === undefined) throw new Refusal(`${formatTicketRef(track)} is not a track here; add it with \`klyro track add ${formatTicketRef(track)}\``);
    if (title.trim() === "") throw new InvalidRequest("a ticket needs a title");
    return this.tracker(track).createTicket(track, repo, title.trim(), body);
  }

  readTicket(ref: TicketRef): Promise<TicketWithParent> {
    return this.tracker(ref).readTicket(ref);
  }

  /** A ticket's title, body and all its comments, for `klyro worker issue` and `klyro ticket text`. */
  readConversation(ref: TicketRef): Promise<TicketConversation> {
    return this.tracker(ref).readConversation(ref);
  }

  /**
   * The same with only the failure reports of CI and the owner's comments, and how
   * many others were left out, for `klyro ticket text --trusted`, which takes GitHub
   * issues only, and refuses another before it reads anything: a name on Linear is
   * one its user picked. Throws when the owner's login cannot be read.
   *
   * Every workflow of the repo comments as the bot that writes the reports, so
   * the whole text of a comment is checked (failure-report.ts). Beside that, only
   * `reportFailure` of ci.yml holds `issues: write` (test/workflows.test.ts).
   * ai-review.yml's `pull-requests: write` is used on the pull request its jobs
   * run for, and the triage reads the failure issue.
   */
  async readTrustedConversation(ref: TicketRef): Promise<{ readonly conversation: TicketConversation; readonly leftOut: number }> {
    if (ref.provider !== "github") throw new Refusal("--trusted reads GitHub issues only: a name on another tracker does not prove who wrote a comment");
    const tracker = this.tracker(ref);
    const owner = (await tracker.owner()).toLowerCase();
    if (owner === "") throw new Error("GitHub did not name your login, so your comments cannot be told from others'");
    const all = await tracker.readConversation(ref);
    // The bot flag counts too, not the name alone; and every workflow is this bot, so the whole text has to be a report.
    const comments = all.comments.filter(({ author, bot, body }) => (bot ? author === WORKFLOW_BOT && isFailureReport(body, ref) : author.toLowerCase() === owner));
    return { conversation: { ...all, comments }, leftOut: all.comments.length - comments.length };
  }

  /** The open tickets of the repo that the owner's login opened, for `klyro worker follow-up` and `klyro ticket issue`. The tracker may list older ones than `since` too. */
  async openedByOwner(at: TicketHome, since: string): Promise<ListedTicket[]> {
    const { tracker, repo } = this.home(at);
    return tracker.listOpenBy(repo, await tracker.owner(), since);
  }

  /** Opens a ticket on no track in the repo, for `klyro worker follow-up` and `klyro ticket issue`. */
  createFollowUp(at: TicketHome, title: string, body: string, options?: FollowUpOptions): Promise<OpenedFollowUp> {
    const { tracker, repo } = this.home(at);
    return tracker.createFollowUp(repo, title, body, options);
  }

  setStatus(ref: TicketRef, status: TicketStatus, options: SetStatusOptions = {}): Promise<void> {
    return this.tracker(ref).setStatus(ref, status, options);
  }

  /**
   * Puts a ticket ahead of the others, or takes that back, as the owner does
   * (`klyro ticket priority` and the web page). Every check is made on one
   * read of the ticket, before anything is written.
   */
  async setPriority(ref: TicketRef, on: boolean): Promise<PriorityChange> {
    const { ticket, parent } = await this.openOnTrack(ref, "only an open ticket is prioritized");
    const changed = isUrgent(ticket) !== on;
    if (changed) await this.tracker(ref).setUrgent(ticket, on);
    return { changed, track: parent, openBlockers: ticket.blockedBy.filter((b) => !b.closed).map((b) => b.ref), blockersUnread: ticket.blockersUnread };
  }

  /**
   * Makes `blocker` block `ticket`, for `klyro ticket block`. The ticket must
   * be open and on a track here; the blocker may be in any repo of the same
   * tracker, and on no track. `added` is false when the link was already there.
   */
  async addBlocker(ticket: TicketRef, blocker: TicketRef): Promise<{ added: boolean; blockerClosed: boolean }> {
    if (ticket.provider !== blocker.provider) {
      throw new Refusal(`${formatTicketRef(ticket)} and ${formatTicketRef(blocker)} are on different trackers; a ticket is blocked only by one of its own tracker`);
    }
    await this.openOnTrack(ticket, "only an open ticket is blocked");
    const { closed } = (await this.readTicket(blocker)).ticket;
    return { added: await this.tracker(ticket).addBlocker(ticket, blocker), blockerClosed: closed };
  }

  /** Reads a ticket and the track here it is on; refuses a closed one, saying `why`, and one on no track here. */
  async openOnTrack(ref: TicketRef, why: string): Promise<Required<TicketWithParent>> {
    const name = formatTicketRef(ref);
    const { ticket, parent } = await this.readTicket(ref);
    if (ticket.closed) throw new Refusal(`${name} is closed; ${why}`);
    if (parent === undefined) throw new Refusal(`${name} is on no track: it is not a sub-issue of a track registered here`);
    if ((await this.deps.registry.get(parent)) === undefined) throw new Refusal(`${name} is on ${formatTicketRef(parent)}, which is not a track here`);
    return { ticket, parent };
  }

  /**
   * Sets a ticket's status as the owner does (`klyro ticket status` and the
   * web page), with the checks readying needs: a worker can only deliver a
   * ticket whose brief says what to do, and a new ticket needs what
   * `klyro brief write --ready` needs. A ticket sent back to ready from later
   * on keeps the brief it was worked on. From every status, its worker must
   * get the secrets the brief names.
   */
  async setStatusChecked(ref: TicketRef, status: string): Promise<TicketStatus> {
    if (!isTicketStatus(status)) throw new InvalidRequest(`"${status}" is not a status; use one of ${STATUSES.join(", ")}`);
    if (status === "ready") {
      const brief = await this.readBrief(ref);
      const name = formatTicketRef(ref);
      if (brief.brief === undefined) {
        throw new Refusal(
          brief.text === undefined ? `${name} has no brief; write one with \`klyro brief write ${name} --file <file> --reviewed <record> --ready\`` : `${name}: ${brief.problem}`,
        );
      }
      if (brief.status === "new") {
        parseBrief(brief.text ?? "", "write");
        if (brief.review !== "current") {
          throw new Refusal(
            `${name}'s brief is not reviewed${
              brief.review === "stale" ? " (it changed after its review)" : brief.review === "untrusted" ? " (someone other than the owner last edited the issue)" : ""
            }; ` + `check and review it (the klyro:brief skill), then \`klyro brief write ${name} --file <file> --reviewed <record> --ready\``,
          );
        }
      }
      const missing = await this.secretProblems(ref, brief.brief);
      if (missing.length > 0) throw new Refusal(secretsRefusal(name, missing));
    }
    await this.setStatus(ref, status);
    return status;
  }

  /**
   * Why the ticket's worker would not get the secrets `brief` names; empty
   * when it would. The runner starts a worker on the ticket's parent, so that
   * is the track asked about. Never rejects, and reads nothing for a brief
   * that names none.
   */
  async secretProblems(ref: TicketRef, brief: Brief): Promise<readonly string[]> {
    if (brief.secrets === undefined) return [];
    const check = this.deps.briefSecrets;
    if (check === undefined) return [NO_CHECK_PROBLEM];
    let track: TicketRef | undefined;
    try {
      const { parent } = await this.readTicket(ref);
      if (parent !== undefined && (await this.deps.registry.get(parent)) !== undefined) track = parent;
    } catch {
      // Without the error, whose text could hold anything.
      return [TRACK_UNREAD_PROBLEM];
    }
    return track === undefined ? [NO_TRACK_PROBLEM] : check(track, ticketRepo(ref), brief.secrets);
  }

  /**
   * Reads a ticket's brief. `brief` is undefined when the body has none;
   * `problem` says why one that exists does not parse. `review` says whether
   * the brief as it stands now was reviewed: `stale` when it changed after,
   * `untrusted` when someone other than the owner last edited the issue body
   * (anyone can recompute the marker, so only the owner's own write counts).
   * `editedByOther` is set only when the body has no brief and someone other
   * than the owner last edited it (or the editor is unknown): a brief someone
   * removed. The review report and the clerk's merge question read it.
   * One GraphQL request reads the body, its last editor and the owner's login.
   */
  async readBrief(ref: TicketRef): Promise<BriefRead> {
    return toBriefRead(ref, await this.tracker(ref).readBrief(ref));
  }

  /** `readBrief` for many tickets in few requests: one result per ref, in order. Never rejects. */
  async readBriefs(refs: readonly TicketRef[]): Promise<Array<PromiseSettledResult<BriefRead>>> {
    const read = await readByProvider(refs, (group, first) => this.tracker(first).readBriefs(group));
    return read.map((r, i) => (r.status === "fulfilled" ? { status: "fulfilled", value: toBriefRead(refs[i] as TicketRef, r.value) } : r));
  }

  /**
   * Posts a `ships: none` ticket's result as a comment whose first line is
   * RESULT_MARKER, and returns its id and link. `klyro worker report` checks
   * the text before it calls this.
   */
  postResult(ref: TicketRef, text: string): Promise<{ id: number; url: string }> {
    return this.tracker(ref).comment(ref, `${RESULT_MARKER}\n\n${text}`);
  }

  /**
   * The ticket's result comment (fetchResultComment), with `sha256`, the hex
   * sha256 of its body exactly as GitHub returned it, so a question can pin
   * the text it was asked about. Undefined when there is none.
   */
  async readResult(ref: TicketRef): Promise<{ id: number; url: string; body: string; sha256: string } | undefined> {
    const result = await this.tracker(ref).readResult(ref);
    if (result === undefined) return undefined;
    return { ...result, sha256: createHash("sha256").update(result.body).digest("hex") };
  }

  /**
   * Writes a brief into the ticket's body, in place of the old one. A brief
   * that replaces another needs `note`, which goes into a comment saying what
   * changed. With `ready`, a ticket in `new` moves to `ready` afterwards.
   *
   * The brief must pass the write checks (BriefMode). `review` is the
   * manager's record of the premise check and review; it must name this
   * brief's hash, and its hash is kept in the body. `ready` needs it, and so
   * does revising a ticket that is already ready, so no ready ticket carries
   * an unreviewed brief. A write without one drops the old review marker.
   *
   * Writing a brief that is already there word for word affirms it: the body
   * still changes, so the owner becomes its last editor again after someone
   * else edited the issue.
   *
   * A write that would change the approved section of a published draft's
   * ticket is refused: it would carry the owner's login.
   *
   * A brief whose worker would not get a secret it names is refused when the
   * ticket is or becomes ready; any other write goes through and gives the
   * problems back as `secretProblems`.
   *
   * Every check runs before anything is written. GitHub has no conditional
   * update for issue bodies, so the body is read again just before the write
   * and the write is refused if it changed meanwhile; that narrows the window
   * for losing someone's edit to the moment of the write.
   */
  async writeBrief(
    ref: TicketRef,
    text: string,
    options: { note?: string; ready?: boolean; review?: ReviewRecord } = {},
  ): Promise<{ revised: boolean; readied: boolean; affirmed: boolean; secretProblems: readonly string[] }> {
    const brief = parseBrief(text, "write");
    const hash = briefHash(brief, ref);
    const name = formatTicketRef(ref);
    if (options.review !== undefined && options.review.briefSha256 !== hash) {
      throw new Error(
        `the review record is for another brief text (reviewed ${options.review.briefSha256.slice(0, 12)}, this brief ${hash.slice(0, 12)}); ` +
          "the brief changed after its review, so check and review it again and write a new record",
      );
    }
    if (options.ready === true && options.review === undefined) {
      throw new Error(`--ready needs --reviewed <file>: the premise check and review of this brief (the klyro:brief skill)`);
    }
    const issue = await this.tracker(ref).readText(ref);
    if (issue.closed) throw new Error(`${name} is closed; reopen it before briefing it`);
    const revised = extractBrief(issue.body).kind !== "none";
    const note = options.note?.trim() ?? "";
    if (revised && note === "") throw new Error(`${name} already has a brief; say what changed with --note, so the worker can see it`);
    const status = issue.status;
    if (options.ready === true) {
      if ((status.status !== "new" && status.status !== "ready") || status.problem !== undefined) {
        throw new Error(`${name} is ${status.status}${status.problem ? ` (${status.problem})` : ""}; --ready moves only a new ticket`);
      }
    }
    if (status.status === "ready" && options.review === undefined) {
      throw new Error(`${name} is ready; a revised brief needs a new review before a worker picks it up: pass --reviewed <file>`);
    }
    const reviewed = options.review !== undefined ? hash : undefined;
    const found = extractBrief(issue.body);
    const affirmed = found.kind === "found" && found.text === renderBrief(brief) && found.reviewed === reviewed;
    const body = withBrief(issue.body, brief, reviewed, affirmed ? new Date(this.deps.clock.now()).toISOString() : undefined);
    if (!sameSection(approvedSection(issue.body), approvedSection(body))) {
      throw new Refusal(`writing this brief would change the approved section of ${name}; put the issue's own text right first, then run the command again`);
    }
    const secretProblems = await this.secretProblems(ref, brief);
    if (secretProblems.length > 0 && (options.ready === true || status.status === "ready")) throw new Refusal(secretsRefusal(name, secretProblems));
    // Last, right before the write: what is read above takes time in which someone can edit the issue.
    const again = await this.tracker(ref).readText(ref);
    if (again.body !== issue.body) throw new Error(`${name}'s body changed while the brief was being written; run the command again`);
    await this.tracker(ref).writeBody(ref, body);
    const noteComment = affirmed ? "the comment with your note" : "the comment saying what changed";
    let readied = false;
    if (options.ready === true) {
      try {
        await this.tracker(ref).setStatus(ref, "ready", { from: ["new", "ready"] });
      } catch (error) {
        const comment = revised ? ` Also, ${noteComment} was not posted; add it by hand.` : "";
        throw new Error(
          `the brief of ${name} was written, but the ticket could not be made ready (${(error as Error).message}); run \`klyro ticket status ${name} ready\`.${comment}`,
        );
      }
      readied = true;
    }
    if (revised) {
      try {
        await this.tracker(ref).comment(ref, `Klyro: the brief was ${affirmed ? "checked again and stands unchanged" : "revised"}. ${note}`);
      } catch (error) {
        const state = readied ? " The ticket is ready." : "";
        throw new Error(`the brief of ${name} was ${affirmed ? "affirmed, unchanged" : "revised"}, but ${noteComment} failed (${(error as Error).message}); add it by hand.${state}`);
      }
    }
    return { revised, readied, affirmed, secretProblems };
  }
}

/** Whether the brief as it stands was reviewed: `stale` when it changed after its review. */
export type BriefReview = "current" | "stale" | "missing" | "untrusted";

/** The cache key a track is kept under. */
export function trackKey(ref: TicketRef): string {
  return `track:${ticketIdentity(ref)}`;
}

/**
 * The titles of a track's tickets, by lowercase ref, from the last read the
 * cache keeps, so it calls no tracker. A cache that cannot be read costs the
 * titles, never the caller's answer.
 */
export async function keptTicketTitles(cache: Pick<ReadCache, "peek">, track: TicketRef): Promise<ReadonlyMap<string, string>> {
  return ticketTitlesFromJson(await cache.peek<unknown>(trackKey(track)).catch(() => undefined));
}

/** What a ticket's body says as a brief, and whether the owner wrote it. */
function toBriefRead(ref: TicketRef, issue: TicketBrief): BriefRead {
  const status = issue.status.status;
  const found = extractBrief(issue.body);
  const byOwner = issue.editor !== undefined && issue.editor.toLowerCase() === issue.viewer.toLowerCase();
  if (found.kind === "none") {
    // A body with no brief, last edited by someone other than the owner, may be a brief someone removed.
    return byOwner ? { status } : { status, editedByOther: true };
  }
  if (found.kind === "unterminated") return { text: "", problem: new BriefMarkerError().message, status };
  try {
    const brief = parseBrief(found.text);
    const review: BriefReview = !byOwner
      ? "untrusted"
      : found.reviewed === undefined
        ? "missing"
        : found.reviewed === briefHash(brief, ref)
          ? "current"
          : "stale";
    return { text: found.text, brief, review, status };
  } catch (error) {
    return { text: found.text, problem: (error as Error).message, status };
  }
}
