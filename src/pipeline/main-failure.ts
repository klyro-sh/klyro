/**
 * Gives a failure of CI on `main` to a triage session (SPEC.md "A failure on
 * `main`"). CI files the issue (`reportMainFailure` in build.ts); each clerk
 * run looks for one that nobody has in hands, and tells the session that is
 * there or starts one. What was told is in `<state>/main-failures.json`, which
 * only the clerk writes and which holds refs, counts and times. Of GitHub's
 * text nothing but the ref goes any further. It calls no model itself.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { DAY } from "../clock.js";
import { isNotFound, writeFileAtomic } from "../fsutil.js";
import { formatTicketRef, parseTicketRef, sameTicket, type TicketRef } from "../refs.js";
import { waitsOnBackgroundShells } from "../sessions/activity.js";
import { type SessionView, TRIAGE_FINISHED_MS } from "../sessions/service.js";
import { failureStartsSince, TRIAGE_SESSION } from "../triage-cost.js";
import { triageIsLive, TRIAGE_PROMPT } from "../triage-start.js";
import { NO_START_WORDS, type NoStart } from "../triage-trouble.js";
import type { ClerkDeps } from "./clerk.js";
import { errorReason } from "./errors.js";
import type { ClerkState } from "./state.js";

/** How the title of every issue `reportMainFailure` files starts; build.ts holds the same text. */
export const FAILURE_TITLE = "CI failed on main";
/** The workflow's own token: as GitHub's list takes it for `creator`, and as its answers name it. */
const WORKFLOW_CREATOR = "app/github-actions";
const WORKFLOW_LOGIN = "github-actions[bot]";

/** The stop rule for one issue: how many notices it gets. */
export const MAX_FAILURE_NOTICES = 3;
/** The stop rule over all issues: how many sessions start for failures in 24 hours. */
export const MAX_FAILURE_STARTS = 3;
/** How long an issue is due, with each notice refused or each start failed, before the owner gets the item. */
const UNGIVEN_MS = 60 * 60_000;

/** The state of these items in `escalated` of clerk.json, and the start of their keys. */
export const MAIN_FAILURE = "main-failure";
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
  /** The last `off` or `paused` that a try to start a session answered; a notice that went out ends it. */
  noStart: z.enum(["off", "paused"]).optional(),
});
type Entry = z.infer<typeof entrySchema>;
const fileSchema = z.strictObject({ version: z.literal(1), issues: z.record(z.string(), entrySchema) });
type Entries = z.infer<typeof fileSchema>["issues"];

export type MainFailureDeps = Pick<ClerkDeps, "pulls" | "tracks" | "registry" | "sessions" | "inbox" | "stateDir" | "clock" | "dryRun" | "triageRepo" | "triageFixes" | "pushAccess" | "startTriage">;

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
 * Gives every open failure that nobody has in hands to the triage, and puts
 * the owner's items in place. Never throws: when something cannot be read,
 * nothing is given and what stood before stays. Answers whether it started a
 * triage session.
 */
export async function giveMainFailures(deps: MainFailureDeps, run: MainFailureRun): Promise<boolean> {
  const { triageRepo, pushAccess } = deps;
  const list = deps.pulls.openIssuesBy?.bind(deps.pulls);
  if (triageRepo === undefined || pushAccess === undefined || list === undefined) return false;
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
    const read: Array<{ readonly ref: TicketRef; readonly due: boolean }> = [];
    for (const ref of failures) {
      const inHands = (await isInHands(deps, tracks, run.viewer, ref)) || asked.some((ticket) => sameTicket(ticket, ref));
      if (inHands === "closed") continue;
      read.push({ ref, due: !inHands && !hasSession(record.entries[keyOf(ref)], views, deps.clock.now()) });
    }
    return await new MainFailures(deps, run, record, triageIsLive(views)).settle(read);
  } catch (error) {
    run.note(`the failures on main could not be read (${errorReason(error)}); nothing is given to the triage, tried again next run`);
    return false;
  }
}

/** Whether one of these tracks or a pull request of the owner has the issue. Throws when one of them cannot be read. */
async function isInHands(deps: MainFailureDeps, tracks: Awaited<ReturnType<MainFailureDeps["registry"]["list"]>>, viewer: string, ref: TicketRef): Promise<boolean | "closed"> {
  const { ticket, parent } = await deps.tracks.readTicket(ref);
  if (ticket.closed) return "closed";
  if (parent !== undefined) {
    const track = tracks.find((entry) => sameTicket(entry.ref, parent));
    if (track !== undefined && !track.switches.paused && !(await deps.tracks.readTicket(parent)).ticket.closed) return true;
  }
  const pulls = await deps.pulls.linked(ref);
  // A draft may be what an ended session left; anyone can open a pull request that says it closes the issue.
  return pulls.some((pull) => pull.state === "open" && !pull.draft && pull.author.toLowerCase() === viewer.toLowerCase());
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
    private readonly readable: boolean,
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
  private noStart: string | undefined;
  private started = false;

  constructor(
    private readonly deps: MainFailureDeps,
    private readonly run: MainFailureRun,
    private readonly record: FailureRecord,
    private live: boolean,
  ) {}

  async settle(read: ReadonlyArray<{ readonly ref: TicketRef; readonly due: boolean }>): Promise<boolean> {
    const { record } = this;
    const now = this.deps.clock.now();
    record.entries = Object.fromEntries(
      read.flatMap(({ ref, due }): Array<[string, Entry]> => {
        const { dueSince = new Date(now).toISOString(), noStart, ...told } = record.entries[keyOf(ref)] ?? { notices: 0 };
        if (due) return [[keyOf(ref), { ...told, dueSince, ...(noStart !== undefined ? { noStart } : {}) }]];
        return told.notices > 0 ? [[keyOf(ref), told]] : [];
      }),
    );
    // First, so that a record that cannot be saved gives nothing.
    const usable = await record.save();
    const due = read.filter((issue) => issue.due).map((issue) => issue.ref);
    const open = usable && this.deps.triageFixes === "prs" ? due.filter((ref) => this.entry(ref).notices < MAX_FAILURE_NOTICES) : [];
    const given = open.length > 0 && (await this.give(open)) ? open : [];
    this.raise(due.filter((ref) => !given.includes(ref)));
    return this.started;
  }

  private entry(ref: TicketRef): Entry {
    return this.record.entries[keyOf(ref)] ?? { notices: 0 };
  }

  /** One notice for all of these. The higher counts are saved first, and put back when the notice does not go out. */
  private async give(refs: readonly TicketRef[]): Promise<boolean> {
    const { record } = this;
    const { note } = this.run;
    const names = refs.map(formatTicketRef).join(", ");
    const before = structuredClone(record.entries);
    const toldAt = new Date(this.deps.clock.now()).toISOString();
    for (const ref of refs) {
      const { session: _last, ...entry } = this.entry(ref);
      record.entries[keyOf(ref)] = { ...entry, notices: entry.notices + 1, toldAt };
    }
    if (!(await record.save())) {
      record.entries = before;
      note(`the triage was not told of the failure on main in ${names}: main-failures.json could not be written; tried again next run`);
      return false;
    }
    const lines = refs.map((ref) => `${formatTicketRef(ref)}: ${FAILURE_TITLE} (notice ${this.entry(ref).notices} of ${MAX_FAILURE_NOTICES})`).join("\n");
    const failed = await this.send(names, lines, refs.length).catch((error: unknown) => ({ why: errorReason(error), answer: undefined }));
    if (failed !== undefined) {
      record.entries = before;
      for (const ref of refs) {
        const { noStart: _last, ...entry } = this.entry(ref);
        record.entries[keyOf(ref)] = { ...entry, ...(failed.answer !== undefined ? { noStart: failed.answer } : {}) };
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

  /** Tells the session that is there, or starts one. Undefined when that went well; throws when a message or a start fails. */
  private async send(names: string, lines: string, count: number): Promise<{ readonly why: string; readonly answer: NoStart | undefined } | undefined> {
    const { deps } = this;
    const { act, note } = this.run;
    const playbook = "Do for each what main-failure.md beside the triage skill says:";
    if (this.live) {
      if (deps.dryRun !== true) await deps.sessions.send(TRIAGE_SESSION, `Klyro's clerk: CI failed on main, and nobody works on it. ${playbook}\n${lines}`, { emptyBox: true });
      act(`tell ${TRIAGE_SESSION} of the failure on main in ${names}`);
      return undefined;
    }
    if (deps.startTriage === undefined) return { why: "this clerk cannot start a triage session", answer: undefined };
    if ((await failureStartsSince(deps.stateDir, deps.clock.now() - DAY)) >= MAX_FAILURE_STARTS) {
      this.noStart = `${MAX_FAILURE_STARTS} triage sessions were started for failures in the last 24 hours`;
      return { why: this.noStart, answer: undefined };
    }
    const answer = await deps.startTriage(`${TRIAGE_PROMPT} This run is for these failures on main only and not for the friction log. ${playbook}\n${lines}`, { failures: count }, note);
    if (answer !== "started") return { why: NO_START_WORDS[answer], answer };
    this.live = true;
    this.started = true;
    act(`start ${TRIAGE_SESSION} for the failure on main in ${names}`);
    return undefined;
  }

  private async sessionThere(): Promise<Entry["session"]> {
    const views = await this.deps.sessions.list({ record: true }).catch(() => []);
    const record = views.find((view) => view.record.name === TRIAGE_SESSION)?.record;
    return record === undefined ? undefined : { name: record.name, startedAt: record.startedAt };
  }

  /** Puts the items of the issues that are still due in place of the ones that stood. */
  private raise(due: readonly TicketRef[]): void {
    const { state, session, act } = this.run;
    const now = this.deps.clock.now();
    const before = { ...state.escalated };
    dropItems(state);
    for (const ref of due) {
      const key = mainFailureKey(ref);
      const stood = before[key];
      const { dueSince } = this.entry(ref);
      // A record that cannot be used does not keep the time; the item does.
      const since = this.record.problem !== undefined && stood !== undefined ? stood.since : dueSince !== undefined ? Date.parse(dueSince) : now;
      const why = this.whyNobody(this.entry(ref), now - since);
      if (why === undefined) continue;
      const name = formatTicketRef(ref);
      const text = `${FAILURE_TITLE}, and nobody works on ${name}: ${why}. Fix it, or put it on a track.`;
      state.escalated[key] = { track: name, session, state: MAIN_FAILURE, since, at: stood?.at ?? now, text };
      if (stood === undefined) act(`raise in the inbox that nobody fixes ${name}`);
    }
  }

  /** Why the triage does not get a due issue, or undefined while it may still get it. */
  private whyNobody({ notices, noStart }: Entry, dueFor: number): string | undefined {
    if (this.record.problem !== undefined) return this.record.problem;
    if (this.deps.triageFixes !== "prs") return "the triage opens issues only (selfImprovement.fixes)";
    if (notices >= MAX_FAILURE_NOTICES) return `the triage was told ${MAX_FAILURE_NOTICES} times`;
    if (!this.live && this.noStart !== undefined) return this.noStart;
    if (!this.live && noStart !== undefined) return NO_START_WORDS[noStart];
    return dueFor >= UNGIVEN_MS ? "the triage could not be told for an hour" : undefined;
  }
}
