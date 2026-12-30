/**
 * Gives a failure of CI on `main` to a triage session (SPEC.md "A failure on
 * `main`"). CI files the issue (`reportMainFailure` in build.ts); each clerk
 * run looks for one that nobody has in hands, or in which a later report names
 * something new, and tells the session that is there or starts one. What was
 * told is in `<state>/main-failures.json`, which only the clerk writes and
 * which holds refs, counts, times and the checked names of test files and jobs.
 * Of GitHub's text nothing but the ref reaches a session. It calls no model
 * itself.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { DAY } from "../clock.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { WORKFLOW_CREATOR, WORKFLOW_LOGIN } from "../github/workflow-bot.js";
import { formatTicketRef, parseTicketRef, sameTicket, type TicketRef } from "../refs.js";
import { waitsOnBackgroundShells } from "../sessions/activity.js";
import { type SessionView, TRIAGE_FINISHED_MS } from "../sessions/service.js";
import { reportedNames } from "../tracks/failure-report.js";
import { failureStartsSince, TRIAGE_SESSION } from "../triage-cost.js";
import { triageIsLive } from "../triage-start.js";
import { NO_START_WORDS, type NoStart } from "../triage-trouble.js";
import type { ClerkDeps } from "./clerk.js";
import { errorReason } from "./errors.js";
import type { ClerkState, Escalation } from "./state.js";
import { tellOrStart } from "./triage-tell.js";

/** How the title of every issue `reportMainFailure` files starts; build.ts holds the same text. */
export const FAILURE_TITLE = "CI failed on main";

/** The stop rule for one issue: how many notices it gets. */
export const MAX_FAILURE_NOTICES = 3;
/** The stop rule over all issues: how many sessions start for failures in 24 hours. */
export const MAX_FAILURE_STARTS = 3;
/** How long an issue is due, with each notice refused or each start failed, before the owner gets the item. */
const UNGIVEN_MS = 60 * 60_000;

/** The state of the item for an issue nobody has in hands in `escalated` of clerk.json, and the start of the key of every item here. */
export const MAIN_FAILURE = "main-failure";
/** The state of the item for a new cause the triage is told no more of. Its key is that of the other item: an issue has one of the two. */
export const MAIN_FAILURE_CAUSE = "main-failure-cause";
export const isMainFailureState = (state: string): boolean => state === MAIN_FAILURE || state === MAIN_FAILURE_CAUSE;
const KEY_PREFIX = `${MAIN_FAILURE}:`;
const keyOf = (ref: TicketRef): string => formatTicketRef(ref).toLowerCase();
/** The key of an issue's entry in `escalated`, which is its Inbox item's id too. */
export const mainFailureKey = (ref: TicketRef): string => `${KEY_PREFIX}${keyOf(ref)}`;
export const isMainFailureKey = (key: string): boolean => key.startsWith(KEY_PREFIX);

const time = z.iso.datetime();
/** Loose: a field a newer Klyro added is written back as it was. */
const entrySchema = z.looseObject({
  notices: z.number().int().min(0),
  /** When the last notice went out, and the session that got it. No session: the clerk stopped before it knew that one got it. */
  toldAt: time.optional(),
  session: z.strictObject({ name: z.string(), startedAt: z.string() }).optional(),
  /** Since when nobody has it in hands. */
  dueSince: time.optional(),
  /** The test files and jobs the issue named when the last notice went out. Missing in an entry of an older Klyro. */
  named: z.array(z.string()).optional(),
  /** The last `off` or `paused` that a try to start a session answered; a notice that went out ends it. */
  noStart: z.enum(["off", "paused"]).optional(),
});
type Entry = z.infer<typeof entrySchema>;
const fileSchema = z.strictObject({ version: z.literal(1), issues: z.record(z.string(), entrySchema) });
type Entries = z.infer<typeof fileSchema>["issues"];

/** An open failure and who has it: nobody (`due`), the session of its last notice or a pull request (`taken`), or an open track or decision (`held`). */
interface OpenFailure {
  readonly ref: TicketRef;
  readonly standing: "due" | "taken" | "held";
}

/** What a notice says: the issues' refs, its first line, a line for each issue, and how many there are. */
interface FailureNotice {
  readonly names: string;
  readonly news: string;
  readonly lines: string;
  readonly count: number;
}

interface ReadFailure extends OpenFailure {
  /** What its text and CI's reports name now; undefined when that was not read. */
  readonly names: readonly string[] | undefined;
  /** The read of its conversation failed. */
  readonly unread: boolean;
}

export type MainFailureDeps = Pick<ClerkDeps, "pulls" | "tracks" | "registry" | "sessions" | "inbox" | "stateDir" | "clock" | "dryRun" | "triageRepo" | "triageFixes" | "pushAccess" | "startTriage" | "triageMergeRules">;

/** What this part shares with the clerk's run. */
export interface MainFailureRun {
  readonly state: Pick<ClerkState, "escalated">;
  /** The session name on the clerk's own items. */
  readonly session: string;
  /** The owner's login. */
  readonly viewer: string;
  readonly act: (line: string) => void;
  readonly note: (line: string) => void;
}

/**
 * Gives every open failure that nobody has in hands, or that names a new
 * cause, to the triage, and puts the owner's items in place. Never throws:
 * when something cannot be read, nothing is given and what stood before stays.
 * Only a conversation that cannot be read holds back no more than its own new
 * cause. Answers whether it started a triage session.
 */
export async function giveMainFailures(deps: MainFailureDeps, run: MainFailureRun): Promise<boolean> {
  const { triageRepo, pushAccess } = deps;
  const list = deps.pulls.openIssuesBy?.bind(deps.pulls);
  if (triageRepo === undefined) {
    // Without a repository no failure can be due.
    dropItems(run.state);
    return false;
  }
  if (pushAccess === undefined || list === undefined) return false;
  try {
    // GitHub filters by the creator; the check of each author does not rest on that.
    const failures = (await list(triageRepo, WORKFLOW_CREATOR)).filter((issue) => issue.author === WORKFLOW_LOGIN && issue.title.startsWith(FAILURE_TITLE)).map((issue) => issue.ref);
    if (failures.length > 0) {
      const access = await pushAccess(triageRepo);
      if (access === "no") {
        // Another machine's owner fixes this repository.
        dropItems(run.state);
        return false;
      }
      if (access !== "yes") throw new Error(`whether you may push to ${triageRepo} is not known`);
    }
    const record = await FailureRecord.open(deps);
    const views = failures.length === 0 ? [] : await deps.sessions.list({ record: deps.dryRun !== true });
    // Every read comes before the first change. The tracks are read again here: this run may have closed a finished one.
    const tracks = failures.length === 0 ? [] : await deps.registry.list();
    const decisions = failures.length === 0 ? [] : ((await deps.inbox?.store.list({ status: "open" })) ?? []);
    const asked = decisions.flatMap(({ posted }) => (posted.ticket === undefined ? [] : [parseTicketRef(posted.ticket)]));
    const open: OpenFailure[] = [];
    for (const ref of failures) {
      // The decisions are on this machine, so GitHub is asked only when none names the issue.
      const standing = asked.some((ticket) => sameTicket(ticket, ref)) ? "held" : await standingOf(deps, tracks, run.viewer, ref);
      if (standing === "closed") continue;
      if (standing !== "free") open.push({ ref, standing });
      else open.push({ ref, standing: hasSession(record.entries[keyOf(ref)], views, deps.clock.now()) ? "taken" : "due" });
    }
    return await new MainFailures(deps, run, record, triageIsLive(views)).settle(open);
  } catch (error) {
    run.note(`the failures on main could not be read (${errorReason(error)}); nothing is given to the triage, tried again next run`);
    return false;
  }
}

/** Whether the issue is closed, one of these tracks (`held`) or a pull request of the owner (`taken`) has it, or neither. Throws when one of them cannot be read. */
async function standingOf(deps: MainFailureDeps, tracks: Awaited<ReturnType<MainFailureDeps["registry"]["list"]>>, viewer: string, ref: TicketRef): Promise<"closed" | "held" | "taken" | "free"> {
  const { ticket, parent } = await deps.tracks.readTicket(ref);
  if (ticket.closed) return "closed";
  if (parent !== undefined) {
    const track = tracks.find((entry) => sameTicket(entry.ref, parent));
    if (track !== undefined && !track.switches.paused && !(await deps.tracks.readTicket(parent)).ticket.closed) return "held";
  }
  const pulls = await deps.pulls.linked(ref);
  // A draft may be what an ended session left; anyone can open a pull request that says it closes the issue.
  return pulls.some((pull) => pull.state === "open" && !pull.draft && pull.author.toLowerCase() === viewer.toLowerCase()) ? "taken" : "free";
}

/** Whether the session that got the last notice is there and not at rest. */
function hasSession({ session, toldAt }: Partial<Entry> = {}, views: readonly SessionView[], now: number): boolean {
  if (session === undefined || toldAt === undefined) return false;
  const view = views.find(({ record }) => record.name === session.name && record.startedAt === session.startedAt);
  if (view === undefined || view.state === "exited" || view.state === "gone") return false;
  const { activity } = view;
  if (activity !== undefined && (activity.state === "working" || activity.state === "retrying" || waitsOnBackgroundShells(activity))) return true;
  // A rest from before the notice does not count: the session gets its full time to take it up.
  return now - Math.max(activity?.since ?? 0, Date.parse(toldAt)) < TRIAGE_FINISHED_MS;
}

function dropItems(state: Pick<ClerkState, "escalated">): void {
  for (const key of Object.keys(state.escalated)) if (isMainFailureKey(key)) delete state.escalated[key];
}

/** `main-failures.json` during one run. */
class FailureRecord {
  /** Why the file cannot be used, in the item's words. */
  problem: string | undefined;

  private constructor(
    private readonly deps: Pick<ClerkDeps, "stateDir" | "dryRun">,
    public entries: Entries,
    readonly readable: boolean,
    private stored: string,
  ) {
    if (!readable) this.problem = "main-failures.json in Klyro's state folder cannot be read. Remove that file, and Klyro starts it afresh";
  }

  /** A missing file holds nothing; one that cannot be read or does not parse is never written. */
  static async open(deps: Pick<ClerkDeps, "stateDir" | "dryRun">): Promise<FailureRecord> {
    try {
      const { issues } = fileSchema.parse(JSON.parse(await readFile(fileOf(deps.stateDir), "utf8")));
      return new FailureRecord(deps, issues, true, JSON.stringify(issues));
    } catch (error) {
      return new FailureRecord(deps, {}, isNotFound(error), "{}");
    }
  }

  /** Writes the entries when they changed. False when that failed, or the file could not be read. */
  async save(): Promise<boolean> {
    if (!this.readable) return false;
    const text = JSON.stringify(this.entries);
    if (this.deps.dryRun === true || text === this.stored) return true;
    try {
      await writeFileAtomic(fileOf(this.deps.stateDir), `${JSON.stringify({ version: 1, issues: this.entries }, null, 2)}\n`);
    } catch {
      this.problem = "main-failures.json in Klyro's state folder cannot be written. Check the disk and the folder's permissions";
      return false;
    }
    this.stored = text;
    return true;
  }
}

const fileOf = (stateDir: string): string => join(stateDir, "main-failures.json");

/** What one run does with the issues it read. */
class MainFailures {
  /** Why no session was started on this run. */
  private limitReason: string | undefined;
  private started = false;

  constructor(
    private readonly deps: MainFailureDeps,
    private readonly run: MainFailureRun,
    private readonly record: FailureRecord,
    private live: boolean,
  ) {}

  async settle(open: readonly OpenFailure[]): Promise<boolean> {
    const { record } = this;
    const read: ReadFailure[] = [];
    for (const issue of open) read.push({ ...issue, ...(await this.readNames(issue)) });
    const now = this.deps.clock.now();
    record.entries = Object.fromEntries(
      read.flatMap(({ ref, standing, names }): Array<[string, Entry]> => {
        const { dueSince = new Date(now).toISOString(), noStart, ...told } = record.entries[keyOf(ref)] ?? { notices: 0 };
        // An older Klyro did not note the names: what the issue names now counts as told.
        if (told.notices > 0 && told.named === undefined && names !== undefined) told.named = [...names];
        if (standing === "due") return [[keyOf(ref), { ...told, dueSince, ...(noStart !== undefined ? { noStart } : {}) }]];
        return told.notices > 0 ? [[keyOf(ref), told]] : [];
      }),
    );
    // First, so that a record that cannot be saved gives nothing.
    const usable = await record.save();
    const newCauses = read.filter((issue) => this.namesNewCause(issue));
    const mayGive = usable && this.deps.triageFixes === "prs";
    const toGive = mayGive ? read.filter((issue) => this.isGivable(issue, newCauses.includes(issue))) : [];
    const given = toGive.length > 0 && (await this.give(toGive)) ? toGive : [];
    this.raise(read.filter((issue) => !given.includes(issue)), newCauses);
    return this.started;
  }

  /** Whether an issue is due for a notice, for either reason, and has one left (SPEC.md "A failure on `main`", "The notice" and "The limits"). */
  private isGivable({ ref, standing }: ReadFailure, hasNewCause: boolean): boolean {
    const isDue = standing === "due" || hasNewCause;
    return isDue && this.entry(ref).notices < MAX_FAILURE_NOTICES;
  }

  /** Whether this run needs the names of an issue (SPEC.md "A failure on `main`", "A new cause"). */
  private needsNames({ ref, standing }: OpenFailure): boolean {
    if (this.deps.triageFixes !== "prs" || !this.record.readable || standing === "held") return false;
    const { notices, named } = this.entry(ref);
    // In hands: only an issue that had a notice can have a new cause.
    if (standing === "taken") return notices > 0;
    // Nobody has it: it can get a notice now, or its entry is of an older Klyro, which is read once to note its names.
    return notices < MAX_FAILURE_NOTICES || named === undefined;
  }

  /** Reads what an issue names, only where this run needs it. */
  private async readNames(issue: OpenFailure): Promise<Pick<ReadFailure, "names" | "unread">> {
    if (!this.needsNames(issue)) return { names: undefined, unread: false };
    const { ref } = issue;
    try {
      const { conversation } = await this.deps.tracks.readTrustedConversation(ref);
      // The owner's comments are in there too, and one that quotes a report does not count.
      const reports = conversation.comments.filter((comment) => comment.bot);
      const named = [reportedNames(conversation.body, ref, "issue"), ...reports.map((comment) => reportedNames(comment.body, ref, "comment"))];
      return { names: [...new Set(named.flatMap((names) => names ?? []))].sort(), unread: false };
    } catch (error) {
      this.run.note(`the reports in ${formatTicketRef(ref)} could not be read (${errorReason(error)}); a new cause there is told once they can be`);
      return { names: undefined, unread: true };
    }
  }

  /** Whether an issue that is in hands names something it did not name at its last notice. */
  private namesNewCause({ ref, standing, names }: ReadFailure): boolean {
    const { named } = this.entry(ref);
    return standing === "taken" && named !== undefined && names?.some((name) => !named.includes(name)) === true;
  }

  private entry(ref: TicketRef): Entry {
    return this.record.entries[keyOf(ref)] ?? { notices: 0 };
  }

  /** One notice for all of these. The higher counts and the names are saved first, and put back when the notice does not go out. */
  private async give(issues: readonly ReadFailure[]): Promise<boolean> {
    const { record } = this;
    const refs = issues.map((issue) => issue.ref);
    const { note } = this.run;
    const names = refs.map(formatTicketRef).join(", ");
    const before = structuredClone(record.entries);
    const toldAt = new Date(this.deps.clock.now()).toISOString();
    for (const { ref, names: read } of issues) {
      const { session: _last, ...entry } = this.entry(ref);
      // Names that could not be read count as not told: a cause is at worst told once more.
      record.entries[keyOf(ref)] = { ...entry, notices: entry.notices + 1, toldAt, named: [...(read ?? entry.named ?? [])] };
    }
    if (!(await record.save())) {
      record.entries = before;
      note(`the triage was not told of the failure on main in ${names}: main-failures.json could not be written; tried again next run`);
      return false;
    }
    const lines = issues.map((issue) => this.lineOf(issue)).join("\n");
    const news = issues.some((issue) => issue.standing === "due") ? "CI failed on main, and nobody works on it" : "CI failed on main again, with a new cause";
    const failed = await this.send({ names, news, lines, count: refs.length }).catch((error: unknown) => ({ why: errorReason(error), noStart: undefined }));
    if (failed !== undefined) {
      record.entries = before;
      for (const { ref, standing } of issues) {
        if (standing !== "due") continue;
        const { noStart: _last, ...entry } = this.entry(ref);
        record.entries[keyOf(ref)] = { ...entry, ...(failed.noStart !== undefined ? { noStart: failed.noStart } : {}) };
      }
      note(`the triage was not told of the failure on main in ${names}: ${failed.why}; tried again next run`);
      if (!(await record.save())) note(`main-failures.json could not be written, so it may count a notice about ${names} that nobody got`);
      return false;
    }
    if (this.deps.dryRun === true) return true;
    const session = await this.sessionThere();
    for (const ref of refs) {
      const { dueSince: _since, noStart: _answer, ...entry } = this.entry(ref);
      record.entries[keyOf(ref)] = { ...entry, ...(session !== undefined ? { session } : {}) };
    }
    if (session === undefined || !(await record.save())) note(`which session was told of ${names} could not be recorded, so the next run may tell the triage again`);
    return true;
  }

  /** The notice's line for an issue: its ref, Klyro's own words and the number of the notice. */
  private lineOf({ ref, standing }: ReadFailure): string {
    const cause = standing === "due" ? "" : ", with a cause the issue did not name before";
    return `${formatTicketRef(ref)}: ${FAILURE_TITLE}${cause} (notice ${this.entry(ref).notices} of ${MAX_FAILURE_NOTICES})`;
  }

  /** Tells the session that is there, or starts one while the limit allows it. Undefined when that went well; throws when a message or a start fails. */
  private async send({ names, news, lines, count }: FailureNotice): Promise<{ readonly why: string; readonly noStart?: NoStart } | undefined> {
    const { deps } = this;
    if (!this.live && (await failureStartsSince(deps.stateDir, deps.clock.now() - DAY)) >= MAX_FAILURE_STARTS) {
      this.limitReason = `${MAX_FAILURE_STARTS} triage sessions were started for failures in the last 24 hours`;
      return { why: this.limitReason };
    }
    const outcome = await tellOrStart(
      deps,
      this.live,
      {
        news,
        only: "these failures on main",
        playbook: "main-failure.md",
        lines,
        what: { failures: count },
        told: `of the failure on main in ${names}`,
        started: `for the failure on main in ${names}`,
      },
      this.run,
    );
    if (typeof outcome === "object") return outcome;
    this.live = true;
    this.started = outcome === "started";
    return undefined;
  }

  private async sessionThere(): Promise<Entry["session"]> {
    const views = await this.deps.sessions.list({ record: true }).catch(() => []);
    const record = views.find((view) => view.record.name === TRIAGE_SESSION)?.record;
    return record === undefined ? undefined : { name: record.name, startedAt: record.startedAt };
  }

  /** Puts the items of the issues that were not given in place of the ones that stood. */
  private raise(issues: readonly ReadFailure[], newCauses: readonly ReadFailure[]): void {
    const { state } = this.run;
    const before = { ...state.escalated };
    dropItems(state);
    for (const issue of issues) {
      const key = mainFailureKey(issue.ref);
      const item = this.itemOf(issue, newCauses.includes(issue), before[key]);
      if (item !== undefined) state.escalated[key] = item;
    }
  }

  /** The item an issue gets, if any; `last` is the one that stood under its key (SPEC.md "A failure on `main`", "The owner's item"). */
  private itemOf(issue: ReadFailure, hasNewCause: boolean, last: Escalation | undefined): Escalation | undefined {
    // An open track or decision has it, so it needs no item.
    if (issue.standing === "held") return undefined;
    const stoodForCause = last?.state === MAIN_FAILURE_CAUSE;
    // An item for a new cause stays on a run that cannot tell whether the cause still stands.
    if (stoodForCause && this.causeUnknown(issue)) return last;
    // In hands: only a new cause with the notices used up needs the owner.
    if (issue.standing === "taken") return hasNewCause ? this.causeItem(issue.ref, stoodForCause ? last : undefined) : undefined;
    // Nobody has it. An item for a new cause has other times than this one.
    return this.nobodyItem(issue.ref, stoodForCause ? undefined : last);
  }

  /** Whether this run cannot tell if a new cause still stands. */
  private causeUnknown({ standing, unread }: ReadFailure): boolean {
    return this.deps.triageFixes === "prs" && (!this.record.readable || (standing === "taken" && unread));
  }

  /** The item for a new cause once the notices are used up. `stood` is the one that stood, which stays as it was while the cause does. */
  private causeItem(ref: TicketRef, stood: Escalation | undefined): Escalation | undefined {
    if (this.entry(ref).notices < MAX_FAILURE_NOTICES) return undefined;
    if (stood !== undefined) return stood;
    const name = formatTicketRef(ref);
    const now = this.deps.clock.now();
    this.run.act(`raise in the inbox that ${name} has a new cause`);
    const text = `${FAILURE_TITLE} with a new cause in ${name}, and the triage was told ${MAX_FAILURE_NOTICES} times. Read the issue, and see whether the open fix covers it.`;
    return { track: "triage", ticket: name, session: this.run.session, state: MAIN_FAILURE_CAUSE, since: now, at: now, text };
  }

  /** The item for an issue that nobody has in hands, or undefined while the triage may still get it. */
  private nobodyItem(ref: TicketRef, stood: Escalation | undefined): Escalation | undefined {
    const now = this.deps.clock.now();
    const { dueSince } = this.entry(ref);
    let since = dueSince === undefined ? now : Date.parse(dueSince);
    // A record that cannot be used does not keep the time; the item does.
    if (this.record.problem !== undefined && stood !== undefined) since = stood.since;
    const why = this.whyNobody(this.entry(ref), now - since);
    if (why === undefined) return undefined;
    const name = formatTicketRef(ref);
    if (stood === undefined) this.run.act(`raise in the inbox that nobody fixes ${name}`);
    return { track: "triage", ticket: name, session: this.run.session, state: MAIN_FAILURE, since, at: stood?.at ?? now, text: `${FAILURE_TITLE}, and nobody works on ${name}: ${why}. Fix it, or put it on a track.` };
  }

  /** Why the triage does not get a due issue, or undefined while it may still get it. */
  private whyNobody({ notices, noStart }: Entry, dueFor: number): string | undefined {
    if (this.record.problem !== undefined) return this.record.problem;
    if (this.deps.triageFixes !== "prs") return "the triage opens issues only (selfImprovement.fixes)";
    if (notices >= MAX_FAILURE_NOTICES) return `the triage was told ${MAX_FAILURE_NOTICES} times`;
    if (!this.live && this.limitReason !== undefined) return this.limitReason;
    if (!this.live && noStart !== undefined) return NO_START_WORDS[noStart];
    return dueFor >= UNGIVEN_MS ? "the triage could not be told for an hour" : undefined;
  }
}
