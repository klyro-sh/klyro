import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import type { Clock } from "../clock.js";
import type { EventBus, NewEvent } from "../events/bus.js";
import { ChangeRefusedError, type ChangeOrigin, type CiRun, type DefaultBranchCiRun, type FindingThreadsRead, type LinkedPull, type ReviewDecision } from "../codehost/codehost.js";
import { LockTimeoutError, withLock } from "../lock.js";
import { activityJson, type SessionActivity, waitsOnBackgroundShells } from "../sessions/activity.js";
import { sessionScreen } from "../runtimes/index.js";
import { sleepsOnWait, type TracksRead } from "./sleeping-waits.js";
import { isOver } from "./ticket-wait.js";
import { checksDoneLine, decisionOverLine, nudgeLine, readWait, reviewLine, sendOnce, ticketDoneLine, type Wait, waitLock } from "../sessions/wait.js";
import type { SessionService, SessionState, SessionView } from "../sessions/service.js";
import type { SessionRestore } from "../sessions/restore.js";
import { activityText, duration } from "../web/shared.js";
import { isStartable, type Ticket } from "../tickets/model.js";
import { type ChangeRef, changeRepo, formatChangeRef, formatTicketRef, parseChangeRef, parseTicketRef, sameTicket, type TicketRef, ticketIdentity, ticketRepo, ticketRepoKey } from "../refs.js";
import { DEFAULT_SWITCHES, type GateSources, type TrackEntry, type TrackRegistry, type TrackSwitches } from "../tracks/registry.js";
import type { TrackService } from "../tracks/service.js";
import type { PushAccess } from "../codehost/access.js";
import type { ListedTicket } from "../tracker/tracker.js";
import type { Inbox } from "../decisions/inbox.js";
import { type Decision, isClerkFindingQuestion } from "../decisions/model.js";
import { mergeRecordDetail, mergeRecordLine, type SkippedGate } from "../gates.js";
import { errorReason } from "./errors.js";
import { holdKey, HoldStore } from "./holds.js";
import { approvalKey, type ClerkState, type ClerkStateStore, type GateRecord, managerKey, mergeQuestionKey, SENT_RETENTION_MS } from "./state.js";
import { dependencyCount, type PullFile } from "./dependencies.js";
import { hasRollbackSection } from "../quality/pr-body.js";
import { scenarioDigest, scenarioGap } from "../quality/scenario.js";
import { watchTrust } from "./trust.js";
import { endedDetail, watchCanaries } from "./canary-watch.js";
import { MAX_PULL_FILES } from "./sensitive-paths.js";
import { type TrackFacts, endedTurnOn, type WatchdogDeps, watchStalls } from "./watchdog.js";
import type { KlyroConfig, TriageMergeRules } from "../config.js";
import type { ComputerReading } from "../platform/computer.js";
import { Acceptance } from "./acceptance.js";
import { blockerEvents, type FreshTrack } from "./blocker-events.js";
import { mergedEventKey, settleClosed, statusBeforeClose } from "./closed-tickets.js";
import { allTicketsClosed, FinishedTracks } from "./finished-track.js";
import { actOnSecretAnswers, awaitsSecretRestart, type SecretAnswerDeps, type SecretAnswers, ticketsRead } from "./secret-answers.js";
import { misuseEvents } from "./secret-misuse.js";
import { nextSignals, type NotMerged, type NotMergedCode, SignalStore } from "./signals.js";
import { TakenFindings } from "./taken-findings.js";
import { FIX_IS_FIXED } from "./finding-answers.js";
import { findingHeadTag, HeldFindings, parseFindingQuestionId } from "./held-findings.js";
import { asksAboutHead, MergeHoldKeeper, mergeQuestionId } from "./merge-hold.js";
import { REMINDER } from "./reminders.js";
import { decisiveCheckRun, type FileChecks, filesHold, hasConflicts, isApproved, isGreen, isStuck, mergeEvidence, notReadyTimer, pullFacts, pullFileChecks, qualityGateGaps, readiness, settleAfresh, settled } from "./merge-rules.js";
import { acceptedOnly, isOwnerMergeKey, mayWaitForOwner, ownerMergeEntry, ownerMergeKey } from "./owner-merge.js";
import { giveMainFailures, isMainFailureKey } from "./main-failure.js";
import { followTriageChanges } from "./triage-changes.js";
import { tellTriage } from "./triage-tell.js";
import { type LoginResumeDeps, resumeSignedIn } from "./login-resume.js";
import { MACOS_JOB, MACOS_RERUNS, rerunDefaultBranch, runnerLess } from "./macos-rerun.js";
import { ciRunHref, type CiRunFound, CiRunStore } from "./ci-runs.js";
import { isUrgent, marksFor } from "../tracker/marks.js";
import { readBudget } from "../github/budget.js";
import { budgetLow, guardLogLine, noteOnce, resetTime } from "../github/budget-guard.js";
import { type StartTriage, triageIsLive } from "../triage-start.js";
import { isTriageStuckKey, TriageTrouble } from "../triage-trouble.js";

export { acceptQuestionId, isClerkAcceptQuestion } from "./acceptance.js";
export { dependencyFacts, mergeEvidence, qualityGateGaps, sensitiveFacts, SETTLE_MS } from "./merge-rules.js";

/** How long the clerk waits before it reads again the PRs that lack only GitHub's merge state, which GitHub works out after a read asks for it. */
export const MERGE_STATE_WAIT_MS = 5_000;
/** How often one run reads such a PR again at most. A track's PRs share each wait. */
export const MERGE_STATE_READS = 3;
/** How many of these waits one run makes over all its tracks: 60 seconds in total. */
export const MERGE_STATE_WAITS_PER_RUN = 12;

/** An approved, green PR that GitHub still blocks this long is reported: a required check that never ran, say. */
export const BLOCKED_REPORT_MS = 30 * 60_000;
/** A green PR whose head lacks the quality gate this long, with its worker still busy, is reported. */
export const GATE_REPORT_MS = 20 * 60_000;
/** A green PR in review with no approval on its head this long, its worker not working, is reported to the manager. */
export const REVIEW_STUCK_MS = 20 * 60_000;
/**
 * A working ticket must lack a live worker this long before it is reported,
 * so a worker the runner starts during a clerk run is not reported as gone.
 */
export const WORKER_GRACE_MS = 10 * 60_000;

const LIVE: ReadonlySet<SessionState> = new Set(["running", "needs-trust", "needs-attention"]);

/** A worker's wait, turn end or silence is reported to its manager once it has lasted this long, so a passing prompt wakes no one. */
export const REPORT_AFTER_MS = 2 * 60_000;
/**
 * A stuck worker the manager was told about and that is still stuck this long
 * after gets its manager one reminder, and the Health page names it after
 * this long again; so does a worker question left unanswered, and a PR that
 * waits in review with no approval.
 */
export const ESCALATE_MS = 20 * 60_000;

/** The session name on an escalation the clerk raises itself; worker names start with `klyro-`. */
export const CLERK_SESSION = "clerk";

/**
 * The text of the clerk's escalation for a merge question the inbox refused.
 * It starts with the PR, which `failedQuestionPull` reads back for the Now
 * page's link: the escalation schema has no field for it.
 */
export function failedQuestionText(pr: string, ticket: string, reason: string): string {
  return `${pr}: the merge question for ${ticket} could not be posted to the inbox (${reason})`;
}

/** The PR a `failedQuestionText` names, or undefined for any other text. */
export function failedQuestionPull(text: string): ChangeRef | undefined {
  const head = /^([^\s:]+): the merge question for /.exec(text)?.[1];
  if (head === undefined) return undefined;
  try {
    return parseChangeRef(head);
  } catch {
    return undefined;
  }
}

/** What the Health page says of a PR that waits in review with no approval on its head, before why it is there. It holds no review text. */
export function reviewStuckText(pr: string, ticket: string, sha7: string, review: string, options: { approvedOnHead?: boolean } = {}): string {
  return options.approvedOnHead === true
    ? `${pr}: ${ticket} waits in review, approved on ${sha7} but not by GitHub (${review})`
    : `${pr}: ${ticket} waits in review with no approval on ${sha7} (${review})`;
}

/** How a `review-stuck` event and escalation name the PR's review decision. */
const REVIEW_WORDS: Readonly<Record<ReviewDecision, string>> = {
  changes_requested: "changes requested",
  review_required: "review required",
  approved: "approved only on an older head",
  none: "no review decision",
};

export { errorReason } from "./errors.js";
export { isAnyClerkMergeQuestion, isTicketMergeQuestion, mergeQuestionId } from "./merge-hold.js";

/**
 * Activity states in which a manager will act on events. A quiet one may be in
 * a long step and reads its events after; its own health check tells the owner.
 * A retrying one resumes by itself; a stalled one does not.
 */
const MANAGER_LISTENING: ReadonlySet<string> = new Set(["working", "idle", "quiet", "retrying"]);

/** The track's manager session, if it has one, and whether it acts on events now. */
function managerOf(sessions: readonly SessionView[], track: string): { readonly manager: SessionView | undefined; readonly listening: boolean } {
  const manager = sessions.find((s) => s.record.role === "manager" && s.record.ref.toLowerCase() === track.toLowerCase());
  const listening = manager !== undefined && manager.state === "running" && (manager.activity === undefined || MANAGER_LISTENING.has(manager.activity.state));
  return { manager, listening };
}

/** What the macOS re-run says about `ci-failed`: hold it this run, or send it, with the last loss's detail when there is one and the run it read on this call when it read one. */
type MacosOutcome = { readonly kind: "wait" } | { readonly kind: "send"; readonly detail?: string; readonly run?: CiRun };
const WAIT: MacosOutcome = { kind: "wait" };
const SEND: MacosOutcome = { kind: "send" };

/** How long the macOS re-run holds `ci-failed` while the head's ci.yml run has not completed. */
export const MACOS_WAIT_MS = 60 * 60_000;

/** The GitHub calls the clerk makes for PRs; tests pass a fake. */
export interface PullHost {
  linked(ticket: TicketRef): Promise<LinkedPull[]>;
  merge(pull: ChangeRef, headSha: string): Promise<void>;
  closeIssue(ref: TicketRef): Promise<void>;
  /** Posts a comment on a ticket from the owner's login: only the record of a result accepted under `gates.acceptResults` (src/gates.ts). */
  commentTicket?(ref: TicketRef, body: string): Promise<void>;
  /** The signed-in GitHub login. Klyro merges only PRs this login opened. */
  viewer(): Promise<string>;
  /**
   * The PR's changed files with their patches. The clerk reads them for the
   * sensitive-path gate and, with hold_new_dependencies on, for dependencies;
   * without it, no PR merges.
   */
  files?(pull: ChangeRef): Promise<PullFile[]>;
  /** Who opened a PR, from which branch into which, and what it closes, read fresh by its number. Without it and `inFull`, no PR of the triage is followed. */
  origin?(pull: ChangeRef, options?: { closes?: boolean }): Promise<ChangeOrigin | undefined>;
  /** One PR by its number, with the read `linked` makes of an open one. */
  inFull?(pull: ChangeRef): Promise<LinkedPull>;
  /** The PR's body, read fresh; the merge question says whether it has a `## Rollback` section. */
  body(pull: ChangeRef): Promise<string>;
  /** The newest `ci.yml` run on headSha with its jobs, read only for a PR whose checks failed; undefined when there is none. */
  ciJobs?(pull: ChangeRef, headSha: string): Promise<CiRun | undefined>;
  /** The newest `ci.yml` run a push to the default branch of `at`'s repo started, with its jobs; undefined when there is none. */
  defaultBranchCi?(at: TicketRef): Promise<DefaultBranchCiRun | undefined>;
  /** Re-runs a CI run's failed jobs, only for a macOS job that got no runner: up to MACOS_RERUNS times per PR head, and on the default branch. */
  rerunFailedJobs?(at: ChangeRef | TicketRef, runId: number): Promise<void>;
  /** The PR's review threads with their text, for held findings (src/pipeline/held-findings.ts) and the owner's own merge (src/pipeline/owner-merge.ts). Without it and the two below, that flow is off. */
  findingThreads?(pull: ChangeRef): Promise<FindingThreadsRead>;
  /**
   * Posts a top-level comment on the PR from the owner's login: only the accept
   * of a held finding the owner signed, and the record of a merge that skipped a
   * gate the owner loosened, or of one `selfImprovement.autoMerge` let through
   * (src/gates.ts).
   */
  comment?(pull: ChangeRef, body: string): Promise<void>;
  /** The open issues of `repo` (`owner/repo`) that `creator` opened, however old. Without it, no failure on `main` is given to anybody. */
  openIssuesBy?(repo: string, creator: string): Promise<ListedTicket[]>;
  /** Replaces the PR's body: only to record an accepted held finding. */
  writeBody?(pull: ChangeRef, body: string): Promise<void>;
}

/**
 * The brief's risk as the merge question names it: a level with whether the
 * PR body has a `## Rollback` section, unknown with a fixed reason, or
 * undefined for no risk line.
 */
type RiskOutcome = { readonly level: "medium" | "high"; readonly rollback: boolean } | { readonly unknown: string } | undefined;

export interface ClerkDeps {
  readonly tracks: Pick<TrackService, "read" | "readTicket" | "setStatus" | "readBrief" | "readResult" | "readTrustedConversation">;
  readonly registry: Pick<TrackRegistry, "list">;
  /** Takes a track off this machine's list. Without it or the inbox, no finished track is asked about (src/pipeline/finished-track.ts). */
  readonly removeTrack?: (ref: TicketRef) => Promise<unknown>;
  readonly sessions: Pick<SessionService, "list" | "stop" | "endUnproven" | "trustProblems" | "answerTrust" | "readScreen" | "send" | "restart" | "compact"> & Partial<Pick<SessionService, "idleHold">>;
  /** Builds the command that restarts a worker, for the stall watchdog and for a secret the owner added; without it, no worker is restarted. */
  readonly restorer?: Pick<SessionRestore, "resumeStart">;
  /** Tells whether a secret the owner added is ready. Without it, `idleHold`, the inbox or the restorer, no answer to a request for a secret is acted on. */
  readonly secrets?: SecretAnswerDeps["secrets"];
  readonly events: Pick<EventBus, "append" | "read" | "cursor">;
  readonly pulls: PullHost;
  readonly state: ClerkStateStore;
  readonly stateDir: string;
  readonly clock: Clock;
  readonly dryRun?: boolean;
  /**
   * The decision inbox. With it, a merge that waits for the owner is asked
   * there and needs a signed answer when the track requires signatures;
   * without it, only `klyro ticket approve-merge` releases one.
   */
  readonly inbox?: Pick<Inbox, "post" | "viewOf" | "store" | "url">;
  /** The stall watchdog's settings; the schema's defaults when missing. */
  readonly watchdog?: KlyroConfig["watchdog"];
  /** The screen reader and display name of the runtime a session runs on, for all that reads one; unset, `sessionScreen`. */
  readonly screens?: NonNullable<WatchdogDeps["screens"]>;
  /** Whether the runtime a session runs on is signed in; asked only while a session is stopped on a login problem. */
  readonly signedIn?: LoginResumeDeps["signedIn"];
  /**
   * The owner's Klyro GitHub App (`github.checksApp.id`): its newest check run
   * on a head decides a quality gate context alone. Null or missing: only the
   * owner's own statuses count.
   */
  readonly checksApp?: number | null;
  /** The owner's own sensitive-path globs (config `sensitivePaths`), added to the built-in list in src/pipeline/sensitive-paths.ts. */
  readonly sensitivePaths?: readonly string[];
  /** The config's gates with no track switch that the clerk uses, as this run read them; missing means their defaults. */
  readonly gates?: Pick<KlyroConfig["gates"], "acceptResults" | "sensitiveExcept" | "folderTrust"> & Partial<Pick<KlyroConfig["gates"], "holdNewDependencies" | "upheldFindings">>;
  /** `selfImprovement.repo`, the only repo whose recorded PRs of the triage are followed; without it, none is. */
  readonly triageRepo?: string;
  /** Reads `selfImprovement.autoMerge`, `requireSignature`, `qualityGate` and the update settings afresh: when a PR of the triage is ready, whether it then merges without asking, and what a triage session is told of the gate. Without it, the strict values hold. */
  readonly triageMergeRules?: () => Promise<TriageMergeRules>;
  /** The owner's push access to `triageRepo`: only a machine whose owner may push there takes its failures on `main`. Without it, none does. */
  readonly pushAccess?: (repo: string) => Promise<PushAccess>;
  /** `selfImprovement.fixes`; at `issues`, its default, no failure on `main` is given to the triage and the owner gets the item. */
  readonly triageFixes?: KlyroConfig["selfImprovement"]["fixes"];
  /** Starts a triage session for its pull requests that something newly stands against, or for failures on `main`; without it, only one that is there is told. */
  readonly startTriage?: StartTriage;
  /** `github.budgetGuardPercent`: below this share of the owner's GitHub budget, a run reads only tickets with an open PR. */
  readonly budgetGuardPercent: number;
  /** Reads whether this computer is short of memory or disk, or overloaded, for the signals; it never throws. Without it, nothing is read and the signals about the computer stay as they are. */
  readonly readComputer?: () => Promise<ComputerReading>;
}

export interface ClerkReport {
  readonly busy: boolean;
  /** One line per thing the clerk did or would do. */
  readonly actions: string[];
  readonly notes: string[];
  readonly events: number;
}

/**
 * The clerk: follows each ticket's PR, moves its status, merges what is
 * green, approved and settled, and writes events for the managers. The
 * triage's PRs are followed too (./triage-changes.ts). It calls no model. One clerk runs at a time; a second exits at once.
 */
export class Clerk {
  private readonly holds: HoldStore;

  constructor(private readonly deps: ClerkDeps) {
    this.holds = new HoldStore(deps);
  }

  async run(): Promise<ClerkReport> {
    try {
      return await withLock(this.lockFile(), { clock: this.deps.clock, waitMs: 0 }, () => this.runLocked());
    } catch (error) {
      if (error instanceof LockTimeoutError) return { busy: true, actions: [], notes: ["another clerk is running"], events: 0 };
      throw error;
    }
  }

  /**
   * Records the owner's go-ahead to merge a ticket's open PR at its current
   * head. A later push makes it stale. Waits for a running clerk to finish.
   */
  async approveMerge(ticket: TicketRef): Promise<LinkedPull> {
    return withLock(this.lockFile(), { clock: this.deps.clock, waitMs: 5 * 60_000 }, async () => {
      const open = (await this.deps.pulls.linked(ticket)).find((p) => p.state === "open");
      if (open === undefined) throw new Error(`${formatTicketRef(ticket)} has no open pull request that closes it`);
      const state = await this.deps.state.read();
      state.approvals[approvalKey(formatChangeRef(open.ref), open.headSha)] = this.deps.clock.now();
      await this.deps.state.write(state, this.deps.clock.now());
      return open;
    });
  }

  /**
   * Sets a ticket to held as the caller's own hold (`klyro ticket status` and
   * the page's "Set status"). A hold the clerk had on it becomes the caller's
   * too: with its record gone, the clerk leaves the ticket alone until it is
   * set back to review. `setHeld` changes the status, with the checks every
   * status set by hand gets, and `record` keeps what the caller said of the
   * hold. Waits for a running clerk to finish, as `approveMerge` does: a clerk
   * that runs could write the record back.
   */
  async holdByHand(ticket: TicketRef, setHeld: () => Promise<unknown>, record: () => Promise<void>): Promise<void> {
    await withLock(this.lockFile(), { clock: this.deps.clock, waitMs: 5 * 60_000 }, async () => {
      // The label first: when it fails, the clerk's own hold stays as it was.
      await setHeld();
      const state = await this.deps.state.read();
      const key = formatTicketRef(ticket).toLowerCase();
      if (state.heldForMerge[key] !== undefined) {
        delete state.heldForMerge[key];
        await this.deps.state.write(state, this.deps.clock.now());
      }
      // Last: when it fails, the hold is the caller's all the same.
      await record();
    });
  }

  /** The hold notes this run started with; none, with one note, when they cannot be read, and none on a dry run, which removes nothing. */
  private async holdNotes(note: (line: string) => void): Promise<Set<string>> {
    if (this.deps.dryRun === true) return new Set();
    try {
      return new Set((await this.holds.read()).keys());
    } catch (error) {
      note(`the reasons of holds could not be read (${errorReason(error)})`);
      return new Set();
    }
  }

  /** Removes the hold notes of a track's tickets that are not on hold any more, also when their label was changed on GitHub. */
  private async dropHoldNotes(tickets: readonly Ticket[], noted: Set<string>, note: (line: string) => void): Promise<void> {
    const over = tickets.filter((t) => t.statusProblem === undefined && (t.closed || t.status !== "held")).map((t) => holdKey(t.ref));
    await this.removeHoldNotes(over.filter((key) => noted.has(key)), noted, note);
  }

  /** Removes the hold notes of tickets on none of `tracks`, which are all the registered ones, read fresh: a track added again would show a note that may be out of date. With no track every note goes; with a ticket list that is cut, none does. */
  private async dropUntrackedHoldNotes(tracks: readonly FreshTrack[], noted: Set<string>, note: (line: string) => void): Promise<void> {
    if (tracks.some((t) => t.track.ticketsTruncated)) return;
    const tracked = new Set(tracks.flatMap((t) => t.track.tickets.map((ticket) => holdKey(ticket.ref))));
    await this.removeHoldNotes([...noted].filter((key) => !tracked.has(key)), noted, note);
  }

  /** A failure empties `noted`, so that the rest of the run neither waits for the lock again nor says the same twice. */
  private async removeHoldNotes(keys: readonly string[], noted: Set<string>, note: (line: string) => void): Promise<void> {
    if (keys.length === 0) return;
    try {
      await this.holds.remove(keys);
    } catch (error) {
      noted.clear();
      note(`the reasons of ended holds could not be removed (${errorReason(error)}); tried again next run`);
    }
  }

  /** Writes events an earlier run could not, oldest first. */
  private async sendOutbox(state: ClerkState, report: ClerkReport): Promise<void> {
    const left: ClerkState["outbox"] = [];
    for (const item of state.outbox) {
      try {
        await this.deps.events.append(parseTicketRef(item.track), [item.event as unknown as NewEvent]);
        (report as { events: number }).events += 1;
      } catch (error) {
        left.push(item);
        report.notes.push(`${item.track}: an earlier event still could not be written (${(error as Error).message})`);
      }
    }
    state.outbox = left;
  }

  private lockFile(): string {
    return join(this.deps.stateDir, "clerk.lock");
  }

  private async runLocked(): Promise<ClerkReport> {
    const state = await this.deps.state.read();
    // This run rebuilds the clerk's own entries; the session watch keeps the workers' ones.
    // Those about the triage's pull requests stay until `trouble.raise` replaces them, and those about failures on `main` until a run that read the issues does, since the page shows what a save in the middle of a run holds.
    // An item for the owner's own merge stays until the tracks are read: it outlives a run that could not judge its PR.
    for (const [key, entry] of Object.entries(state.escalated)) if (entry.session === CLERK_SESSION && !isTriageStuckKey(key) && !isMainFailureKey(key) && !isOwnerMergeKey(key)) delete state.escalated[key];
    /** The keys of the owner-merge items this run wrote again, or keeps because it could not judge their PR. */
    const ownerMerges = new Set<string>();
    const keepOwnerMerges = (track: string) => {
      for (const [key, entry] of Object.entries(state.escalated)) if (isOwnerMergeKey(key) && entry.track.toLowerCase() === track.toLowerCase()) ownerMerges.add(key);
    };
    const report: ClerkReport = { busy: false, actions: [], notes: [], events: 0 };
    if (this.deps.dryRun !== true) await this.sendOutbox(state, report);
    const listedAt = this.deps.clock.now();
    const sessions = await this.deps.sessions.list();
    const workers = sessions.filter((v) => v.record.role === "worker" && LIVE.has(v.state));
    const stopped = new Set<string>();
    const entries = await this.deps.registry.list();
    if (this.deps.dryRun !== true) this.dropGateRecords(state, report, new Set(entries.map((e) => formatTicketRef(e.ref).toLowerCase())));
    let viewer: string | undefined;
    try {
      viewer = await this.deps.pulls.viewer();
    } catch (error) {
      // PRs wait for the next run; the session watch below needs no GitHub.
      report.notes.push(`GitHub could not be reached (${(error as Error).message}); PRs are followed next run`);
      for (const entry of entries) keepOwnerMerges(formatTicketRef(entry.ref));
    }
    // The budget guard: below its share, a run reads only tickets that had an open PR; merges and the watches go on.
    const budgetNow = this.deps.clock.now();
    const percent = this.deps.budgetGuardPercent;
    const low = viewer === undefined || percent === 0 ? undefined : budgetLow(await readBudget(this.deps.stateDir, budgetNow), budgetNow, percent);
    if (low !== undefined) {
      report.notes.push(`GitHub's ${low.resource} budget is below ${percent}% until ${resetTime(low.reset)} UTC: read only tickets with an open PR`);
      if (this.deps.dryRun !== true) noteOnce(this.deps.stateDir, "clerk", low.resource, low.reset, guardLogLine(budgetNow, "clerk", low, percent, "the clerk reads only tickets with an open PR"));
    }
    // The review waits this run kept; only a run that read every track and ticket drops the rest.
    const reviewWaits = new Set<string>();
    let readAll = viewer !== undefined;
    /** The tracks read fresh this run, and the tickets the clerk held for a merge answer when it started, lowercased: for the blocker events. */
    const fresh: FreshTrack[] = [];
    const heldAtStart = new Set(Object.keys(state.heldForMerge));
    /** What the stall watchdog needs of each track read this run, keyed by the lowercased track. */
    const facts = new Map<string, TrackFacts>();
    /** The tickets, lowercased, this run skipped under the budget guard or failed to follow: their signals stay as they are. */
    const skipped = new Set<string>();
    /** The approved PRs this run left open, and why, by their ticket, lowercased: for the signals. */
    const notMerged = new Map<string, NotMerged>();
    /** The CI runs each track's run found, written to ci-runs.json once at the end. */
    const ciRuns: CiRunFound[] = [];
    /** One ref in each repo of the tracks and their tickets, keyed by the repo. */
    const repos = new Map<string, TicketRef>();
    /** The waits for a merge state this run may still make. */
    let mergeStateWaits = MERGE_STATE_WAITS_PER_RUN;
    const { inbox, removeTrack } = this.deps;
    const finished = inbox === undefined || removeTrack === undefined ? undefined : new FinishedTracks({ ...this.deps, inbox, removeTrack });
    const act = (line: string) => void report.actions.push(this.deps.dryRun === true ? `would ${line}` : line);
    const note = (line: string) => void report.notes.push(line);
    /** The tracks this run closed, lowercased: nothing below follows them. */
    const closedTracks = new Set<string>();
    const taken = new TakenFindings({ stateDir: this.deps.stateDir, clock: this.deps.clock, events: this.deps.events, dryRun: this.deps.dryRun === true, act, note });
    const links = viewer === undefined ? [] : await taken.links();
    const holdNotes = viewer === undefined ? new Set<string>() : await this.holdNotes(note);
    for (const entry of entries) {
      if (viewer === undefined) break;
      const name = formatTicketRef(entry.ref);
      let view;
      try {
        view = await this.deps.tracks.read(entry.ref);
      } catch (error) {
        report.notes.push(`${name}: could not be read (${(error as Error).message})`);
        keepOwnerMerges(name);
        readAll = false;
        continue;
      }
      if (!view.fresh) {
        report.notes.push(`${name}: GitHub is rate limited; skipped until it answers`);
        keepOwnerMerges(name);
        readAll = false;
        continue;
      }
      fresh.push({ entry, track: view.track });
      await this.dropHoldNotes(view.track.tickets, holdNotes, note);
      // Under the budget guard, the tickets this run still reads: those whose last read had an open PR, with that PR.
      const withPull = new Map<string, NonNullable<ClerkState["tickets"][string]["pull"]>>();
      if (low !== undefined) {
        for (const [key, info] of Object.entries(state.tickets)) if (info.track.toLowerCase() === name.toLowerCase() && info.pull !== undefined) withPull.set(key.toLowerCase(), info.pull);
      }
      for (const ref of [entry.ref, ...view.track.tickets.map((t) => t.ref)]) if (!repos.has(ticketRepoKey(ref))) repos.set(ticketRepoKey(ref), ref);
      // What the session watch reads: each ticket as GitHub shows it now.
      const before = { ...state.tickets };
      for (const [key, info] of Object.entries(state.tickets)) if (info.track.toLowerCase() === name.toLowerCase()) delete state.tickets[key];
      // Tickets closed since the clerk last read them open (closed-tickets.ts).
      const unfinished = new Set<string>();
      for (const ticket of view.track.tickets) {
        const key = formatTicketRef(ticket.ref).toLowerCase();
        const last = statusBeforeClose(ticket, before[key]);
        if (last !== undefined) unfinished.add(key);
        // The last status stays on record until the clerk looked for a merged PR, so a failed read is tried again next run.
        state.tickets[key] = { track: name, status: last ?? ticket.status, closed: ticket.closed, ciPending: false };
      }
      const save = () => (this.deps.dryRun === true ? Promise.resolve() : this.deps.state.write(state, this.deps.clock.now()));
      const run = new TrackRun(this.deps, state, report, entry.ref, entry.switches, entry.gateSources, viewer, save, sessions);
      /** A ticket this run should have followed and did not, so its status may still change. */
      let unfollowed: string | undefined;
      const follow = async (ticket: Ticket) => {
        const key = formatTicketRef(ticket.ref).toLowerCase();
        try {
          const worker = workers.find((w) => sameTicket(parseTicketRef(w.record.ref), ticket.ref));
          await run.ticket(ticket, worker !== undefined, worker?.activity?.state, worker?.record.name);
          settleClosed(ticket, state.tickets[key], { finished: run.finished.has(formatTicketRef(ticket.ref)), pullsRead: run.pullsRead.has(key) });
        } catch (error) {
          report.notes.push(`${formatTicketRef(ticket.ref)}: ${(error as Error).message}`);
          run.keepOwnerMerge(ticket, error);
          readAll = false;
          unfollowed = formatTicketRef(ticket.ref);
          skipped.add(key);
        }
        // Under the guard, a ticket whose linked PRs this run did not read (the read failed, or the owner holds it) keeps its PR on record,
        // so a later low run still reads it. A ticket read in full keeps only what that read found.
        if (!run.pullsRead.has(key)) keepPull(state, ticket, withPull);
      };
      for (const ticket of view.track.tickets) {
        const key = formatTicketRef(ticket.ref).toLowerCase();
        if (!needsClerk(ticket) && !unfinished.has(key)) continue;
        if (low !== undefined && !withPull.has(key)) {
          // Not read until the budget resets; its review wait is kept, since this run did not read everything.
          run.keepOwnerMerge(ticket);
          readAll = false;
          unfollowed = formatTicketRef(ticket.ref);
          skipped.add(key);
          continue;
        }
        await follow(ticket);
      }
      // After every ticket of the track, so its PRs share each wait, and one that a merge above put back to unknown is read again too.
      mergeStateWaits = await this.followMergeStateWaits(run, entry, report, follow, mergeStateWaits);
      run.noteMergeStateWaits();
      for (const key of run.reviewWaits) reviewWaits.add(key);
      for (const key of run.ownerMerges) ownerMerges.add(key);
      for (const [key, left] of run.notMerged) notMerged.set(key, left);
      for (const worker of workers) {
        const ref = parseTicketRef(worker.record.ref);
        const ticket = view.track.tickets.find((t) => sameTicket(t.ref, ref));
        if (ticket === undefined || !(run.finished.has(formatTicketRef(ticket.ref)) || isFinished(ticket))) continue;
        if (await this.stopFinished(worker, formatTicketRef(ticket.ref), report)) stopped.add(worker.record.name);
      }
      const startable = view.track.tickets.filter(isStartable).length;
      if (!entry.switches.paused && !view.track.closed) {
        run.readyFloor(startable, allTicketsClosed(view.track));
        run.urgentTickets(view.track.tickets);
      }
      facts.set(name.toLowerCase(), {
        closed: view.track.closed,
        startable,
        floor: entry.switches.readyFloor ?? DEFAULT_SWITCHES.readyFloor,
        briefable: view.track.tickets.filter(isBriefable).map((t) => formatTicketRef(t.ref)),
      });
      await run.postGateRecords();
      try {
        await run.flush();
      } catch (error) {
        // Kept in the outbox: the next run writes them before anything else.
        report.notes.push(`${name}: events could not be written (${(error as Error).message}); retried next run`);
      }
      await run.dropPostedRecords();
      const needed = (ticket: Ticket) => needsClerk(ticket) || unfinished.has(formatTicketRef(ticket.ref).toLowerCase());
      await taken.settle(links, { ref: entry.ref, tickets: view.track.tickets, merged: run.merged, unmerged: run.unmerged, needed, outbox: state.outbox });
      ciRuns.push(...run.ciRunsFound);
      if (finished === undefined) continue;
      try {
        const ofTrack = (w: SessionView) => w.record.track?.toLowerCase() === name.toLowerCase() || view.track.tickets.some((t) => sameTicket(t.ref, parseTicketRef(w.record.ref)));
        const running = workers.find((w) => !stopped.has(w.record.name) && ofTrack(w));
        const busy = running !== undefined ? `${running.record.name} still runs` : unfollowed !== undefined ? `${unfollowed} could not be followed on this run` : undefined;
        const result = await finished.follow({ entry, track: view.track, reread: () => this.deps.tracks.read(entry.ref), busy, sessions: sessions.filter((s) => !stopped.has(s.record.name)), act, note });
        for (const session of result.stopped) stopped.add(session);
        if (result.closed) closedTracks.add(name.toLowerCase());
      } catch (error) {
        note(`${name}: whether it is finished could not be followed (${errorReason(error)}); tried again next run`);
      }
    }
    // Not `readAll`: that is also false when only a ticket's PRs were not read.
    const everyTrack = fresh.length === entries.length;
    if (everyTrack) await this.dropUntrackedHoldNotes(fresh, holdNotes, note);
    try {
      await finished?.dropUnlisted(entries.map((e) => e.ref), { act, note });
    } catch (error) {
      note(`the questions about finished tracks could not be read (${errorReason(error)}); tried again next run`);
    }
    // Also under the budget guard, as tickets with an open PR are, and also with no track registered.
    const trouble = await TriageTrouble.open(this.deps);
    const saveState = () => (this.deps.dryRun === true ? Promise.resolve() : this.deps.state.write(state, this.deps.clock.now()));
    if (viewer !== undefined) await followTriageChanges(this.deps, { state, trouble, viewer, fresh: new Set(fresh.map((f) => ticketIdentity(f.entry.ref))), act, note, save: saveState });
    // Before the pull requests are told, so that one session takes both.
    const startedForFailures = viewer !== undefined && low === undefined && (await giveMainFailures(this.deps, { state, session: CLERK_SESSION, viewer, act, note }));
    const triageLive = await tellTriage(this.deps, { trouble, act, note }, startedForFailures || triageIsLive(sessions));
    await trouble.raise(state, CLERK_SESSION, triageLive, act);
    // Under the budget guard the default branches wait for a later run.
    if (low === undefined) await this.rerunDefaultBranches([...repos.values()], state, report);
    for (const key of Object.keys(state.escalated)) if (isOwnerMergeKey(key) && !ownerMerges.has(key)) delete state.escalated[key];
    // A PR held, made a draft, retargeted or closed was not waiting on review this run:
    // its wait starts over when it comes back, so it is never reported at once.
    if (readAll) {
      for (const key of Object.keys(state.gateMissingSince)) if (key.endsWith("#review") && !reviewWaits.has(key)) delete state.gateMissingSince[key];
    }
    const clerkHolds = (ref: TicketRef): boolean => {
      const key = formatTicketRef(ref).toLowerCase();
      return heldAtStart.has(key) || state.heldForMerge[key] !== undefined;
    };
    await this.sendByTrack(state, report, blockerEvents(state.sent, { tracks: fresh, everyTrack, clerkHolds, now: this.deps.clock.now() }), "blocker");
    const kept = entries.filter((e) => !closedTracks.has(formatTicketRef(e.ref).toLowerCase()));
    const trackNames = kept.map((e) => formatTicketRef(e.ref));
    const active = new Set(kept.filter((e) => !e.switches.paused).map((e) => formatTicketRef(e.ref).toLowerCase()));
    const followed = sessions.filter((s) => !stopped.has(s.record.name));
    // Before anything is typed into a session: one whose hooks are not proven gets nothing.
    const canaries = await watchCanaries(this.deps, state, report, followed);
    await this.reportUnproven(state, report, followed, trackNames, canaries.ended);
    const left = followed.filter((s) => !canaries.ended.has(s.record.name));
    const resumed = await resumeSignedIn(this.deps, state, report, left.filter((s) => !canaries.unproven.has(s.record.name)), active);
    const secretDeps = this.secretAnswerDeps();
    const secrets: SecretAnswers =
      secretDeps === undefined
        ? { quiet: new Set(), served: new Set() }
        : await actOnSecretAnswers(secretDeps, {
            state,
            report,
            listedAt,
            sessions: left,
            unproven: canaries.unproven,
            resumed,
            tracks: new Set(trackNames.map((name) => name.toLowerCase())),
            active,
            tickets: ticketsRead(fresh, state.tickets),
            waitMs: ESCALATE_MS,
            save: saveState,
          });
    const told = await this.watchSessions(state, report, left, trackNames, resumed, facts, canaries.unproven, secrets.quiet);
    // Misused placeholders: local files only, so it runs when GitHub cannot be reached.
    const misuses = await misuseEvents(state.sent, { stateDir: this.deps.stateDir, tracks: kept.map((e) => e.ref), sessions, now: this.deps.clock.now(), note });
    await this.sendByTrack(state, report, misuses, "secret-misuse");
    // Folder-trust questions: local inputs only, so they run when GitHub cannot be reached.
    await watchTrust(this.deps, state, report, left, trackNames);
    // Stalled sessions: local inputs and this run's reads only, so it runs when GitHub cannot be reached.
    const watched = kept.map((e) => ({ name: formatTicketRef(e.ref), paused: e.switches.paused }));
    await watchStalls(this.deps, state, report, left, watched, facts, told, secrets.served);
    // Every event of this run has its key in `sent` by now. Without GitHub the run read nothing a signal could change by.
    if (this.deps.dryRun !== true && viewer !== undefined) {
      const store = new SignalStore({ stateDir: this.deps.stateDir });
      const [{ signals }, computer] = await Promise.all([store.read(), this.deps.readComputer?.()]);
      try {
        await store.write(nextSignals(signals, { now: this.deps.clock.now(), sent: state.sent, tickets: state.tickets, registered: entries, fresh, skipped, notMerged, computer }));
      } catch (error) {
        // The error code only: its message names a path on this machine.
        note(`signals.json could not be written (${(error as NodeJS.ErrnoException).code ?? "error"})`);
      }
    }
    if (this.deps.dryRun !== true && ciRuns.length > 0) {
      try {
        await new CiRunStore({ stateDir: this.deps.stateDir }).record(ciRuns, this.deps.clock.now());
      } catch (error) {
        // The error code only: its message names a path on this machine.
        report.notes.push(`ci-runs.json could not be written (${(error as NodeJS.ErrnoException).code ?? "error"}); those CI runs get no link`);
      }
    }
    if (this.deps.dryRun !== true) await this.deps.state.write(state, this.deps.clock.now());
    return report;
  }

  /** Re-runs each repo's default branch CI whose macOS job got no runner (src/pipeline/macos-rerun.ts). */
  private async rerunDefaultBranches(repos: readonly TicketRef[], state: ClerkState, report: ClerkReport): Promise<void> {
    const read = this.deps.pulls.defaultBranchCi?.bind(this.deps.pulls);
    const rerun = this.deps.pulls.rerunFailedJobs?.bind(this.deps.pulls);
    if (read === undefined || rerun === undefined) return;
    for (const at of repos) {
      const { action, note, once } = await rerunDefaultBranch(at, { read, rerun, dryRun: this.deps.dryRun === true });
      if (action !== undefined) report.actions.push(action);
      if (note === undefined || (once !== undefined && state.sent[once] !== undefined)) continue;
      report.notes.push(note);
      if (once !== undefined) state.sent[once] = this.deps.clock.now();
    }
  }

  /**
   * Waits, and follows again the PRs of a track that lack only GitHub's merge
   * state, up to MERGE_STATE_READS times and `left` waits. Returns the waits the run still has.
   */
  private async followMergeStateWaits(run: TrackRun, entry: TrackEntry, report: ClerkReport, follow: (ticket: Ticket) => Promise<void>, left: number): Promise<number> {
    for (let read = 0; read < MERGE_STATE_READS && left > 0 && run.awaitsMergeState; read += 1) {
      if (await this.budgetIsLow()) break;
      left -= 1;
      await this.deps.clock.sleep(MERGE_STATE_WAIT_MS);
      for (const { pr, ticket } of run.takeMergeStateWaits()) {
        const now = await this.ticketAfterWait(entry, ticket.ref);
        if (typeof now === "string") report.notes.push(`${pr}: ${now}; checked again next run`);
        else await follow(now);
      }
    }
    return left;
  }

  /** The ticket read afresh after a wait, during which the owner may have held it or changed a gate; or why its PR must wait for the next run. */
  private async ticketAfterWait(entry: TrackEntry, ref: TicketRef): Promise<Ticket | string> {
    const t = formatTicketRef(ref);
    try {
      const track = (await this.deps.registry.list()).find((e) => sameTicket(e.ref, entry.ref));
      if (track === undefined || !isDeepStrictEqual([track.switches, track.gateSources], [entry.switches, entry.gateSources])) {
        return `the settings of ${formatTicketRef(entry.ref)} changed during the wait`;
      }
      const { ticket, parent } = await this.deps.tracks.readTicket(ref);
      return parent !== undefined && sameTicket(parent, entry.ref) ? ticket : `${t} left ${formatTicketRef(entry.ref)} during the wait`;
    } catch (error) {
      return `could not read ${t} again (${errorReason(error)})`;
    }
  }

  /** Whether GitHub's budget is below the guard's share now, so this run makes no extra reads. */
  private async budgetIsLow(): Promise<boolean> {
    const percent = this.deps.budgetGuardPercent;
    const now = this.deps.clock.now();
    return percent !== 0 && budgetLow(await readBudget(this.deps.stateDir, now), now, percent) !== undefined;
  }

  /** Drops the gate records no run can settle or post any more: older than the event keys are kept, or of a track that is gone. */
  private dropGateRecords(state: ClerkState, report: ClerkReport, tracks: ReadonlySet<string>): void {
    for (const [key, record] of Object.entries(state.gateRecords ?? {})) {
      if (this.deps.clock.now() - record.at <= SENT_RETENTION_MS && tracks.has(record.track.toLowerCase())) continue;
      delete state.gateRecords?.[key];
      report.notes.push(
        record.confirmed
          ? `${record.pr}: the gate record comment was never posted; dropped`
          : `${record.pr}: whether Klyro merged it was never learned; its gate record was dropped`,
      );
    }
  }

  /**
   * Ends the worker of a ticket that is done, so it no longer takes a slot
   * from the next one. One in the middle of a turn is left for a later run.
   * Its worktree stays: the janitor removes it once nothing in it would be
   * lost, a stricter check than the one a stop makes. Returns whether the
   * worker is gone.
   */
  private async stopFinished(worker: SessionView, ticket: string, report: ClerkReport): Promise<boolean> {
    const { name } = worker.record;
    if (worker.activity?.state === "working") {
      report.notes.push(`${name}: ${ticket} is done; stopped once its turn ends`);
      return false;
    }
    if (this.deps.dryRun === true) {
      report.actions.push(`would stop ${name} (${ticket} is done)`);
      return false;
    }
    try {
      await this.deps.sessions.stop(name, { keepWorktree: true });
    } catch (error) {
      report.notes.push(`${name}: could not be stopped (${(error as Error).message}); tried again next run`);
      return false;
    }
    report.actions.push(`stop ${name} (${ticket} is done)`);
    return true;
  }

  /**
   * Watches each worker by what its session does (its hooks, transcript and
   * screen; no model call), with each ticket's last-known status, so it runs
   * even when GitHub cannot be read. A worker that waits on a prompt, ended
   * its turn while its ticket is still being built, went quiet, or stalled on
   * an API error is reported to its track's manager once per cause. A stall
   * only the owner can fix is raised to them at once. For anything else, a
   * manager that listens gets one reminder ESCALATE_MS later; another
   * ESCALATE_MS later, or at once when no manager listens or the stall came
   * back after the manager was told, the Health page names the worker
   * (`managerKey`), so an outage never loops between the manager and the
   * worker. A worker question is already an event (`klyro worker ask`).
   */
  private async watchSessions(state: ClerkState, report: ClerkReport, sessions: readonly SessionView[], tracks: readonly string[], resumed: ReadonlySet<string>, read: TracksRead, unproven: ReadonlySet<string>, quiet: ReadonlySet<string>): Promise<Set<string>> {
    const now = this.deps.clock.now();
    /** Workers that got a carry-on line or a nudge this run: no event, no escalation, and no watchdog message for them this run. */
    const lined = new Set<string>(resumed);
    const pending = new Map<string, Array<{ key: string; event: NewEvent }>>();
    // The worker entries are rebuilt below; the clerk's own (a merge question that failed) stay.
    for (const [key, entry] of Object.entries(state.escalated)) if (entry.session !== CLERK_SESSION) delete state.escalated[key];
    for (const worker of sessions) {
      const activity = worker.activity;
      if (worker.record.role !== "worker" || !LIVE.has(worker.state) || activity === undefined || resumed.has(worker.record.name)) continue;
      // The clerk acts on the owner's answer about its secret, now or in a later run: nothing for the worker or its manager to do.
      if (activity.state === "idle" && quiet.has(worker.record.name)) continue;
      const t = worker.record.ref;
      const info = state.tickets[t.toLowerCase()];
      const track = tracks.find((name) => name.toLowerCase() === (info?.track ?? worker.record.track ?? "").toLowerCase());
      if (track === undefined || info?.closed === true) continue;
      // Its canary has not passed: src/pipeline/canary-watch.ts ends it or lets it go on, and nothing is typed into it.
      const held = unproven.has(worker.record.name);
      if (!held && activity.state === "idle" && info !== undefined && (await this.carryOnOrNudge(state, report, worker, activity, info))) {
        lined.add(worker.record.name);
        continue;
      }
      // The owner added its secret after this run read the answers: the next run acts on it.
      if (activity.state === "idle" && (await this.waitsOnAddedSecret(state, worker.record.name))) continue;
      // Asleep until another ticket ends or the owner answers a decision, which this clerk follows: nothing for its manager to clear.
      if (activity.state === "idle" && (await sleepsOnWait(this.deps.stateDir, worker.record.name, { tickets: state.tickets, decisions: this.deps.inbox?.store, now, tracks, read }))) continue;
      // A worker whose turn ended while its background shells run is resumed by its runtime when they end: not idle.
      const building = info !== undefined && isBuilding(info) && !waitsOnBackgroundShells(activity);
      const cause = causeOf(activity.state, building);
      if (cause === undefined || now - activity.since < REPORT_AFTER_MS || (held && (cause === "worker-idle" || cause === "worker-quiet"))) continue;
      const name = worker.record.name;
      // A run of API errors is one cause, however often the worker fails in it.
      const key = `${cause}:${name.toLowerCase()}:${activity.failure?.runAt ?? activity.since}`;
      const text = activityText(activityJson(activity), now);
      if (cause !== "worker-question" && state.sent[key] === undefined) {
        const list = pending.get(track) ?? [];
        list.push({ key, event: { type: cause, ticket: t, session: name, detail: managerHint(cause, name, t, text, activity.failure) } });
        pending.set(track, list);
      }
      // A question was sent when it was asked; another cause when this clerk first reported it.
      const told = cause === "worker-question" ? activity.since : (state.sent[key] ?? now);
      // A quiet manager may be in a long step; its events wait for it, and its own health check warns the owner.
      const { manager, listening } = managerOf(sessions, track);
      const raise = (at: string, why: string) => {
        state.escalated[at] = { track, ticket: t, session: name, state: activity.state, since: activity.since, at: now, text: `${t}: worker ${text}; ${why}` };
      };
      if (activity.failure?.ownerOnly === true) {
        raise(key, "only you can fix it");
        continue;
      }
      // Only the manager can clear the rest: one reminder, then the Health page names it. The owner gets no item.
      const again = activity.failure !== undefined && activity.since > told;
      if (listening && !again) {
        if (now - told < ESCALATE_MS) continue;
        const reminder = `${key}:reminded`;
        const reminded = state.sent[reminder];
        if (reminded === undefined) {
          const list = pending.get(track) ?? [];
          list.push({ key: reminder, event: { type: cause, ticket: t, session: name, detail: reminderText(cause, name, t, text, activity.failure) } });
          pending.set(track, list);
          continue;
        }
        if (now - reminded < ESCALATE_MS) continue;
      }
      const why = again ? "it stalled again after the manager was told" : (listening
        ? `the manager has not cleared it in ${duration(now - told)}, though Klyro reminded it`
        : `no manager is listening on ${track}${manager === undefined ? "" : ` (${manager.record.name} is ${manager.activity !== undefined ? activityText(activityJson(manager.activity), now) : manager.state})`}`);
      raise(managerKey(key), why);
    }
    for (const items of pending.values()) for (const { key } of items) state.sent[key] = now;
    await this.sendByTrack(state, report, new Map([...pending].map(([track, items]) => [track, items.map((i) => i.event)])), "session");
    return lined;
  }

  /** What the step on the owner's answers about secrets needs; undefined when a part is missing, and the step then does nothing. */
  private secretAnswerDeps(): SecretAnswerDeps | undefined {
    const { inbox, restorer, secrets, sessions, stateDir, clock, dryRun } = this.deps;
    if (inbox === undefined || restorer === undefined || secrets === undefined || sessions.idleHold === undefined) return undefined;
    return { inbox, restorer, secrets, sessions: sessions as SecretAnswerDeps["sessions"], stateDir, clock, dryRun };
  }

  /** Whether the worker waits on its request for a secret that the owner has answered with `added` and this clerk has not acted on. */
  private async waitsOnAddedSecret(state: ClerkState, name: string): Promise<boolean> {
    if (this.secretAnswerDeps() === undefined) return false;
    const wait = await readWait(this.deps.stateDir, name).catch(() => undefined);
    return wait?.decision !== undefined && awaitsSecretRestart(await this.decision(wait.decision), state.sent);
  }

  /** A decision, or undefined when it cannot be read. */
  private async decision(id: string): Promise<Decision | undefined> {
    return this.deps.inbox?.store.get(id).catch(() => undefined);
  }

  /** Tells each ended worker's manager why, under the key `watchWorker` uses, so the general event does not follow. A worker on no track has no manager; `klyro session list` shows the reason. */
  private async reportUnproven(state: ClerkState, report: ClerkReport, sessions: readonly SessionView[], tracks: readonly string[], ended: ReadonlyMap<string, string>): Promise<void> {
    const due = new Map<string, NewEvent[]>();
    for (const { record } of sessions) {
      const reason = ended.get(record.name);
      if (reason === undefined) continue;
      const own = (state.tickets[record.ref.toLowerCase()]?.track ?? record.track ?? "").toLowerCase();
      const track = tracks.find((name) => name.toLowerCase() === own);
      if (track === undefined) continue;
      state.sent[workerGoneKey(record.ref)] = this.deps.clock.now();
      due.set(track, [...(due.get(track) ?? []), { type: "worker-gone", ticket: record.ref, session: record.name, detail: endedDetail(record.name, reason) }]);
    }
    await this.sendByTrack(state, report, due, "worker-gone");
  }

  /** Writes events the caller already marked in `state.sent`. A track whose log cannot be written gets them from the outbox next run. */
  private async sendByTrack(state: ClerkState, report: ClerkReport, due: ReadonlyMap<string, readonly NewEvent[]>, what: string): Promise<void> {
    for (const [track, events] of due) {
      try {
        if (this.deps.dryRun !== true) await this.deps.events.append(parseTicketRef(track), events);
        (report as { events: number }).events += events.length;
      } catch (error) {
        for (const event of events) state.outbox.push({ track, event: { ...event } });
        report.notes.push(`${track}: ${what} events could not be written (${(error as Error).message}); retried next run`);
      }
    }
  }

  /**
   * An idle worker gets the one line its recorded wait is due, or else one
   * nudge per idle spell. True when a line went out (or would, in a dry run):
   * the worker then gets no event this run.
   */
  private async carryOnOrNudge(state: ClerkState, report: ClerkReport, worker: SessionView, activity: SessionActivity, info: ClerkState["tickets"][string]): Promise<boolean> {
    let wait: Wait | undefined;
    try {
      wait = await readWait(this.deps.stateDir, worker.record.name);
    } catch {
      wait = undefined;
    }
    if (wait !== undefined && wait.stoppedAt !== undefined && wait.sentAt === undefined && wait.on !== "compact") {
      return this.sendDueWaitLine(state, report, worker.record, wait, info);
    }
    // A wait that covers this turn end holds the nudge back, unless it is a compaction that is done.
    if (wait?.stoppedAt !== undefined && !(wait.on === "compact" && wait.compactedAt !== undefined)) return false;
    return this.nudgeIdle(state, report, worker, activity, info);
  }

  /**
   * Whether the worker's screen can be read, shows no typed line and does not say that its last
   * turn ended at the usage limit or on a lost sign-in, which only the owner can help; read right
   * before anything is written.
   */
  private async screenClear(record: SessionView["record"]): Promise<boolean> {
    const screen = await this.deps.sessions.readScreen(record.name, { styles: true });
    const reader = (this.deps.screens ?? sessionScreen)(record).reader;
    return screen !== undefined && reader.typedText(screen) === undefined && endedTurnOn(reader, screen) === undefined;
  }

  /**
   * A stopped ci, review, ticket or decision wait whose thing happened (the checks
   * on its head finished, a review newer than the wait asks for changes, the other
   * ticket is done or closed, or the decision is answered or withdrawn) gets its one
   * fixed line; `sentAt` is claimed before the send and cleared if it fails.
   */
  private async sendDueWaitLine(state: ClerkState, report: ClerkReport, record: SessionView["record"], wait: Wait, info: ClerkState["tickets"][string]): Promise<boolean> {
    const { name } = record;
    const line = await this.carryOnLine(state, name, wait, info);
    if (line === undefined || !(await this.screenClear(record))) return false;
    if (this.deps.dryRun === true) {
      report.actions.push(`would tell ${name} to carry on (${wait.on})`);
      return true;
    }
    try {
      const sent = await sendOnce(this.deps.stateDir, name, wait.at, this.deps.clock.now(), (current) => current.stoppedAt !== undefined, () => this.deps.sessions.send(name, line), waitLock(this.deps.clock));
      if (!sent) return false;
    } catch (error) {
      report.notes.push(`${name}: carry-on not sent (${errorReason(error)})`);
      return false;
    }
    // A ci line answers one finish of the head's checks: a later ci wait on that head gets none until they run again.
    const pull = info.pull;
    if (wait.on === "ci" && pull !== undefined) {
      const done = state.sent[checksDoneKey(pull.pr, pull.head)];
      if (done !== undefined) state.sent[checksToldKey(name, pull.pr, pull.head)] = done;
    }
    report.actions.push(`tell ${name} to carry on (${wait.on})`);
    return true;
  }

  /**
   * A worker idle REPORT_AFTER_MS with no wait, while its ticket is being
   * built or has changes requested, gets one nudge per idle spell, unless the
   * watchdog already messaged it in this spell, its screen shows a typed line,
   * or its background shells still run.
   */
  private async nudgeIdle(state: ClerkState, report: ClerkReport, worker: SessionView, activity: SessionActivity, info: ClerkState["tickets"][string]): Promise<boolean> {
    const name = worker.record.name;
    const now = this.deps.clock.now();
    if (now - activity.since < REPORT_AFTER_MS || waitsOnBackgroundShells(activity)) return false;
    const building = isBuilding(info);
    const fixing = info.status === "review" && info.pull?.changesRequested === true;
    if (!building && !fixing) return false;
    const key = `nudge:${name.toLowerCase()}:${activity.since}`;
    if (state.sent[key] !== undefined) return false;
    // The watchdog already told it to settle the findings in this idle spell.
    if (fixing && state.stallFixes.some((f) => f.cause === "review-finding" && f.action === "message" && f.session.toLowerCase() === name.toLowerCase() && f.at >= activity.since)) {
      return false;
    }
    if (!(await this.screenClear(worker.record))) return false;
    if (this.deps.dryRun === true) {
      report.actions.push(`would nudge ${name}`);
      return true;
    }
    try {
      await this.deps.sessions.send(name, nudgeLine(Math.floor((now - activity.since) / 60_000), worker.record.ref, info.status));
    } catch (error) {
      report.notes.push(`${name}: nudge not sent (${errorReason(error)})`);
      return false;
    }
    state.sent[key] = now;
    report.actions.push(`nudge ${name}`);
    return true;
  }

  /** The line a stopped ci, review, ticket or decision wait is due, from the ticket as last read and the decision's file; undefined while it is not due. */
  private async carryOnLine(state: ClerkState, name: string, wait: Wait, info: ClerkState["tickets"][string]): Promise<string | undefined> {
    if (wait.decision !== undefined) {
      const decision = await this.decision(wait.decision);
      // A secret the owner added needs no word of the manager's: the clerk restarts the worker with it.
      if (decision === undefined || decision.status === "open" || (this.secretAnswerDeps() !== undefined && awaitsSecretRestart(decision, state.sent))) return undefined;
      return decisionOverLine(wait.decision);
    }
    if (wait.on === "ticket") {
      const other = wait.ticket === undefined ? undefined : state.tickets[wait.ticket.toLowerCase()];
      return wait.ticket !== undefined && other !== undefined && isOver(other) ? ticketDoneLine(wait.ticket) : undefined;
    }
    const pull = info.pull;
    if (pull === undefined) return undefined;
    const key = pull.pr.toLowerCase();
    if (wait.on === "ci") {
      if (wait.head !== pull.head || info.ciPending) return undefined;
      const done = state.sent[checksDoneKey(pull.pr, pull.head)];
      // Already told for this finish of the head's checks: a second ci wait on the same head is not woken again.
      if (done === undefined || state.sent[checksToldKey(name, pull.pr, pull.head)] === done) return undefined;
      return checksDoneLine(pull.pr);
    }
    if (!pull.changesRequested) return undefined;
    const seen = state.reviewSeen[key];
    if (seen === undefined) return undefined;
    const reviewAt = seen.reviewAt === "" ? Number.NaN : Date.parse(seen.reviewAt);
    return seen.markAt > wait.at || reviewAt > wait.at ? reviewLine(pull.pr) : undefined;
  }
}

const ACTIVE: readonly string[] = ["working", "review", "held"];

/** The sent key of a ticket's `worker-gone` event, from its ref as text. */
const workerGoneKey = (ticket: string): string => `worker-gone:${ticket.toLowerCase()}`;

/** A ticket a manager could brief next: open and new, with no status problem and no open or unread blocker. */
function isBriefable(ticket: Ticket): boolean {
  return !ticket.closed && ticket.status === "new" && ticket.statusProblem === undefined && ticket.blockersUnread === 0 && !ticket.blockedBy.some((b) => !b.closed);
}

/** Closed and still marked done by its tracker. The status alone does not tell: every closed ticket reads as done. Exported for tests. */
export function isFinished(ticket: Ticket): boolean {
  return ticket.closed && marksFor(ticket.ref.provider).marked(ticket).includes("done");
}

/**
 * Open tickets in working, review or held, and closed ones that still carry
 * one of those statuses: GitHub closes a ticket when its PR merges, and the
 * clerk then moves it to done. Exported for tests.
 */
export function needsClerk(ticket: Ticket): boolean {
  if (ticket.closed) return marksFor(ticket.ref.provider).marked(ticket).some((status) => ACTIVE.includes(status));
  return ticket.statusProblem === undefined && ["working", "review", "held"].includes(ticket.status);
}

/**
 * Under the budget guard, puts back the open PR a ticket's last read found when this run did not read its linked PRs
 * (the read failed, or the owner holds it), so the next low run still reads the ticket. A no-op without the guard.
 */
function keepPull(state: ClerkState, ticket: Ticket, withPull: ReadonlyMap<string, NonNullable<ClerkState["tickets"][string]["pull"]>>): void {
  const key = formatTicketRef(ticket.ref).toLowerCase();
  const pull = withPull.get(key);
  const entry = state.tickets[key];
  if (pull !== undefined && entry !== undefined && entry.pull === undefined) entry.pull = pull;
}

/**
 * The clerk's work on one track in one run; events are written together at the end.
 * Exported for tests; only `Clerk` runs it.
 */
export class TrackRun {
  /** Tickets this run moved to done, as `owner/repo#n`; what was read of them before still says otherwise. */
  readonly finished = new Set<string>();
  /** The `<pr>#review` waits this run kept; the clerk drops every other one after a run that read everything. */
  readonly reviewWaits = new Set<string>();
  /** The keys of the owner-merge items this run wrote, or keeps because it could not judge their PR; the clerk drops the others. */
  readonly ownerMerges = new Set<string>();
  /**
   * How far this run got with the owner-merge item of each ticket, lowercased:
   * its linked PRs were read and it has no open one, its open PR was read and
   * the item is not decided yet, or the item is decided. No entry: not read.
   */
  private readonly ownerMergeProgress = new Map<string, { readonly state: "no-pull" | "decided" } | { readonly state: "read"; readonly pull: LinkedPull }>();
  /** The tickets, lowercased, whose linked PRs this run read and put on record (an open PR, or none). */
  readonly pullsRead = new Set<string>();
  /** The PR of each ticket this run finished for a merge, keyed by its lowercased ref; in a dry run, of each it would finish or merge. */
  readonly merged = new Map<string, string>();
  /** The tickets, lowercased, whose linked PRs this run read and found neither open nor merged. */
  readonly unmerged = new Set<string>();
  /** The approved open PR of each ticket, lowercased, that this run's last look at it did not merge and that does not wait for the owner, with why. */
  readonly notMerged = new Map<string, NotMerged>();
  /** The failed CI runs this run sent ci-failed for, with a run URL; the clerk writes them to ci-runs.json once the run ends. */
  readonly ciRunsFound: CiRunFound[] = [];
  /** The PRs that lack only GitHub's merge state, keyed by their lowercased ref, each with its ticket. */
  private readonly mergeStateWaits = new Map<string, { readonly pr: string; readonly ticket: Ticket }>();
  private readonly pending: Array<{ key: string; event: NewEvent }> = [];
  /** The gate records whose comment this run posted; dropped once their events are written or in the outbox. */
  private readonly postedRecords: string[] = [];
  /** Each ticket's brief, read at most once per run and shared by the ships, scenario, risk and acceptance checks; a failed read fails them all. */
  private readonly briefs = new Map<string, ReturnType<TrackService["readBrief"]>>();
  /** The `ships: none` acceptance flow, sharing this run's brief reads, events and report. */
  private readonly accepts: Acceptance;
  /** The held review finding flow: has the worker fix each, or asks the owner, and acts on their signed answer. */
  private readonly held: HeldFindings;
  /** The clerk's own holds for a merge answer: when one ends, and the "Hold it" that keeps it. */
  private readonly holds: MergeHoldKeeper;

  constructor(
    private readonly deps: ClerkDeps,
    private readonly state: ClerkState,
    private readonly report: ClerkReport,
    private readonly track: TicketRef,
    private readonly switches: TrackSwitches,
    /** Where each gate's value in `switches` comes from, for the records. */
    private readonly gateSources: GateSources,
    private readonly viewer: string,
    /** Writes the clerk's state now, right after a change on GitHub it must not forget. */
    private readonly save: () => Promise<void>,
    /** Every session as this run read them; the review wait asks whether the track's manager listens. */
    private readonly sessions: readonly SessionView[],
  ) {
    this.accepts = new Acceptance(deps, {
      track,
      readBrief: (ref) => this.readBrief(ref),
      emit: (key, event) => this.emit(key, event),
      act: (line) => this.act(line),
      note: (line) => this.note(line),
      done: (t) => {
        if (!this.dry) {
          delete this.state.heldForMerge[t.toLowerCase()];
          delete this.state.workerMissing[t.toLowerCase()];
        }
        this.finished.add(t);
      },
      sent: (key) => this.state.sent[key] !== undefined,
      sentAt: (key) => this.state.sent[key],
      sentWith: (prefix) => Object.keys(this.state.sent).some((key) => key.startsWith(prefix)),
      recordNow: (key, event) => this.recordNow(key, event),
    });
    this.holds = new MergeHoldKeeper(deps, { state, act: (line) => this.act(line), note: (line) => this.note(line), save });
    this.held = new HeldFindings(deps, {
      track,
      state,
      clerkSession: CLERK_SESSION,
      emit: (key, event) => this.emit(key, event),
      now: () => this.now,
      act: (line) => this.act(line),
      note: (line) => this.note(line),
      save,
    });
  }

  private get now(): number {
    return this.deps.clock.now();
  }

  private get dry(): boolean {
    return this.deps.dryRun === true;
  }

  /** The ticket's brief as GitHub has it on this run: read fresh once per run, never kept across runs. */
  private readBrief(ref: TicketRef): ReturnType<TrackService["readBrief"]> {
    const key = ticketIdentity(ref);
    let read = this.briefs.get(key);
    if (read === undefined) {
      read = this.deps.tracks.readBrief(ref);
      this.briefs.set(key, read);
    }
    return read;
  }

  /** Whether a PR lacks only the merge state GitHub has not worked out yet. */
  get awaitsMergeState(): boolean {
    return this.mergeStateWaits.size > 0;
  }

  /**
   * The tickets of the PRs that lack only GitHub's merge state, to follow
   * again with `ticket()` from the start: it reads the PR, and with it the
   * head, the approval, the checks and the gates, afresh. Forgets them and
   * their briefs, so the next look decides anew.
   */
  takeMergeStateWaits(): ReadonlyArray<{ readonly pr: string; readonly ticket: Ticket }> {
    const waits = [...this.mergeStateWaits.values()];
    this.mergeStateWaits.clear();
    for (const { ticket } of waits) this.briefs.delete(ticketIdentity(ticket.ref));
    return waits;
  }

  /** Notes each PR still left without GitHub's merge state. */
  noteMergeStateWaits(): void {
    for (const { pr } of this.mergeStateWaits.values()) this.note(`${pr}: ready, but GitHub has not worked out yet whether it can merge; checked again next run`);
  }

  /** Adds a note to the report once: a ticket followed again in one run says it only the first time. */
  private note(line: string): void {
    if (!this.report.notes.includes(line)) this.report.notes.push(line);
  }

  /** Queues the event once per key; true when it was queued now, false when the key was already sent or queued. */
  private emit(key: string, event: NewEvent): boolean {
    if (this.keyTaken(key)) return false;
    this.pending.push({ key, event });
    return true;
  }

  /** Whether an event was sent, or waits to be, under this key. */
  private keyTaken(key: string): boolean {
    return this.state.sent[key] !== undefined || this.pending.some((p) => p.key === key);
  }

  /**
   * Saves the event in the outbox with its key marked sent, in one write, so
   * a stop right after loses neither; the next run writes it. A failed save
   * throws and leaves both out.
   */
  private async recordNow(key: string, event: NewEvent): Promise<void> {
    const item = { track: formatTicketRef(this.track), event: { ...event } };
    this.state.outbox.push(item);
    this.state.sent[key] = this.now;
    try {
      await this.save();
    } catch (error) {
      this.state.outbox = this.state.outbox.filter((queued) => queued !== item);
      delete this.state.sent[key];
      throw error;
    }
  }

  private act(line: string): void {
    const action = `${this.dry ? "would " : ""}${line}`;
    // A dry run changes nothing, so a ticket followed again would list the same action again.
    if (!this.dry || !this.report.actions.includes(action)) this.report.actions.push(action);
  }

  /**
   * Writes the queued events and marks their keys sent. Events that cannot be
   * written go to the outbox, because what caused them (a merge, a label
   * move) may not happen again for a later run to notice.
   */
  async flush(): Promise<void> {
    if (this.pending.length === 0) return;
    for (const { key } of this.pending) this.state.sent[key] = this.now;
    if (this.dry) {
      (this.report as { events: number }).events += this.pending.length;
      return;
    }
    try {
      await this.deps.events.append(this.track, this.pending.map((p) => p.event));
      (this.report as { events: number }).events += this.pending.length;
    } catch (error) {
      const track = formatTicketRef(this.track);
      for (const { event } of this.pending) this.state.outbox.push({ track, event: { ...event } });
      throw error;
    }
  }

  /**
   * Writes this track's confirmed gate records: the event, then the comment on
   * the PR. A comment that fails keeps its record for the next run, and the
   * event's key keeps that run from writing the event twice.
   */
  async postGateRecords(): Promise<void> {
    const track = formatTicketRef(this.track).toLowerCase();
    for (const [key, record] of Object.entries(this.state.gateRecords ?? {})) {
      if (!record.confirmed || record.track.toLowerCase() !== track) continue;
      const { pr } = record;
      this.emit(`gate-skipped:${record.gate}:${key}:${record.head}`, { type: "gate-skipped", ticket: record.ticket, pr, detail: mergeRecordDetail(pr, record.line) });
      if (this.dry) {
        this.act(`post the gate record comment on ${pr}`);
        continue;
      }
      try {
        if (this.deps.pulls.comment === undefined) throw new Error("this code host cannot post comments");
        await this.deps.pulls.comment(parseChangeRef(pr), record.line);
        this.postedRecords.push(key);
      } catch (error) {
        this.note(`${pr}: the gate record comment could not be posted (${errorReason(error)}); posted again next run`);
      }
    }
  }

  /**
   * Forgets the gate records whose comment was posted; called once `flush` wrote their events or put them in the outbox.
   * Saved at once, so a stop later in the run does not make the next one post the comment again.
   */
  async dropPostedRecords(): Promise<void> {
    if (this.postedRecords.length === 0) return;
    for (const key of this.postedRecords) delete this.state.gateRecords?.[key];
    try {
      await this.save();
    } catch (error) {
      this.note(`${formatTicketRef(this.track)}: the posted gate records could not be saved as posted (${errorReason(error)}); saved again at the end of the run`);
    }
  }

  /**
   * Marks a gate record's merge as real, and saves it before anything else
   * happens to the ticket. When the save fails it throws with the record as it
   * was, so nothing is posted or moved on a state the next run cannot see.
   */
  private async confirmRecord(record: GateRecord): Promise<void> {
    record.confirmed = true;
    try {
      await this.save();
    } catch (error) {
      record.confirmed = false;
      throw error;
    }
  }

  /** Settles the gate records of merges whose outcome an earlier run never learned, from the ticket's PRs as just read. */
  private async settleRecords(pulls: readonly LinkedPull[]): Promise<void> {
    if (this.dry) return;
    for (const pull of pulls) {
      const key = formatChangeRef(pull.ref).toLowerCase();
      const record = this.state.gateRecords?.[key];
      if (record === undefined || record.confirmed) continue;
      if (pull.state === "merged" && pull.headSha === record.head) await this.confirmRecord(record);
      else delete this.state.gateRecords?.[key];
    }
  }

  /** The ticket's linked PRs. When one of the owner's cannot be taken for the ticket's alone, its manager is told why, once per head and reason. */
  private async linkedOrTold(ref: TicketRef): Promise<LinkedPull[]> {
    const t = formatTicketRef(ref);
    const prefix = `merge-blocked:link:${t.toLowerCase()}:`;
    let linked: LinkedPull[];
    try {
      linked = await this.deps.pulls.linked(ref);
    } catch (error) {
      if (error instanceof ChangeRefusedError) {
        this.emit(`${prefix}${error.headSha}:${error.code}`, { type: "merge-blocked", ticket: t, pr: formatChangeRef(error.change), detail: error.message });
      }
      throw error;
    }
    for (const key of Object.keys(this.state.sent)) if (key.startsWith(prefix)) delete this.state.sent[key];
    return linked;
  }

  /** `workerActivity` is the live worker's activity state, when its hooks recorded one; `workerName` its session name. */
  async ticket(ticket: Ticket, workerLive: boolean, workerActivity?: string, workerName?: string): Promise<void> {
    const t = formatTicketRef(ticket.ref);
    this.notMerged.delete(t.toLowerCase());
    // An acceptance question counts only while its ticket is in review.
    if (!ticket.closed && ticket.status !== "review") await this.accepts.withdraw(ticket, undefined, `${t} left review`);
    // A clerk hold ends when the ticket leaves held, or when its PR goes stale (merge-hold.ts); a later hold is the owner's.
    if (ticket.status !== "held") delete this.state.heldForMerge[t.toLowerCase()];
    const clerkHeld = this.state.heldForMerge[t.toLowerCase()] !== undefined;
    // A ticket held for any other reason is the owner's or the manager's; leave it.
    if (ticket.status === "held" && !clerkHeld) return;

    const linked = await this.linkedOrTold(ticket.ref);
    // Anyone can write "Closes owner/repo#n" in a PR, even in another repo.
    // Only the owner's own PRs speak for a ticket; the rest are ignored.
    const pulls = linked.filter((p) => p.author.toLowerCase() === this.viewer.toLowerCase());
    const undecided = pulls.find((p) => p.state === "open");
    this.ownerMergeProgress.set(t.toLowerCase(), undecided === undefined ? { state: "no-pull" } : { state: "read", pull: undecided });
    for (const p of linked) {
      if (!pulls.includes(p) && p.state === "open") {
        this.note(`${t}: ignored ${formatChangeRef(p.ref)} by ${p.author || "an unknown account"}; only your own PRs count`);
      }
    }
    await this.settleRecords(pulls);
    // The janitor reads these to tell a pushed branch after GitHub deletes it.
    if (pulls.length > 0) this.state.pullHeads[t.toLowerCase()] = { at: this.now, heads: pulls.map((p) => p.headSha) };
    const open = pulls.find((p) => p.state === "open");
    const merged = pulls.find((p) => p.state === "merged");
    if (open === undefined && merged === undefined) this.unmerged.add(t.toLowerCase());
    else this.unmerged.delete(t.toLowerCase());
    // This run read the ticket's PRs and none is open: a closed PR's head and review must not outlive it.
    // Clerk.run already rebuilds a read track's tickets without a pull; this keeps TrackRun right on its own.
    if (open === undefined) {
      delete this.state.tickets[t.toLowerCase()]?.pull;
      this.pullsRead.add(t.toLowerCase());
    }

    // A merged PR finishes the ticket, unless the ticket was reopened and set
    // back to working for more work (the old PR is history), or the PR was
    // merged by hand into another branch than the default one.
    if (
      open === undefined &&
      merged !== undefined &&
      (ticket.closed || (ticket.status !== "working" && merged.baseRef === merged.defaultBranch))
    ) {
      return this.finishMerged(ticket, merged);
    }
    // Closed by hand, not by a merge: the owner's call, or its manager's for a problem already gone, so leave its labels.
    if (ticket.closed) {
      // Closed by hand while a question waited: the close stands, so a later answer must not move it.
      await this.accepts.withdraw(ticket, undefined, `${t} was closed`, true);
      // A ships: none ticket closed after its result was accepted, by the owner or under gates.acceptResults, with its status not yet written.
      if (linked.length === 0 && !isFinished(ticket) && (this.accepts.autoAccepted(ticket) || (await this.accepts.hasAcceptAnswer(ticket)))) await this.accepts.check(ticket, linked, true);
      for (const p of pulls) {
        await this.withdrawStaleMergeQuestions(p, `${t} was closed`, true);
        await this.held.withdraw(p.ref, `${t} was closed`);
      }
      return;
    }

    if (open === undefined) {
      const closed = pulls.find((p) => p.state === "closed");
      if (closed !== undefined) {
        await this.withdrawStaleMergeQuestions(closed, `${formatChangeRef(closed.ref)} was closed without merging`, true);
        await this.held.withdraw(closed.ref, `${formatChangeRef(closed.ref)} was closed without merging`);
      }
      if (closed !== undefined && ticket.status !== "working") {
        const pr = formatChangeRef(closed.ref);
        this.emit(`pr-closed:${pr.toLowerCase()}`, {
          type: "pr-closed",
          ticket: t,
          pr,
          detail: `${pr} was closed without merging; ${t} is still ${ticket.status}`,
        });
      }
      if (ticket.status === "working") this.watchWorker(ticket, workerLive);
      if (ticket.status === "review") await this.accepts.check(ticket, linked, false);
      return;
    }
    await this.withdrawStaleMergeQuestions(open, `${formatChangeRef(open.ref)} has a new head, ${open.headSha.slice(0, 7)}`);
    // A reopened or new PR: forget that an earlier one was closed.
    for (const p of pulls) if (p.state === "closed") delete this.state.sent[`pr-closed:${formatChangeRef(p.ref).toLowerCase()}`];
    this.workerSeen(t);
    const known = this.state.tickets[t.toLowerCase()];
    if (known !== undefined) {
      known.ciPending = open.checks === "pending";
      // The stall watchdog reads whether a reviewer asked for changes on this head: GitHub's decision, the owner's own klyro/review status
      // failing, or the configured App's decisive klyro/review run completed without success (fails closed, like the gate).
      // A cut read may hide a newer run, so the App's runs then say nothing here; the gate itself holds the PR.
      const reviewRun = open.checkRunsTruncated ? undefined : decisiveCheckRun(open, "klyro/review", this.deps.checksApp ?? null);
      const reviewFailed =
        (reviewRun !== undefined && reviewRun.status === "completed" && reviewRun.conclusion !== "success") ||
        open.statuses.some(
          (s) => s.context === "klyro/review" && s.creator.toLowerCase() === this.viewer.toLowerCase() && (s.state === "failure" || s.state === "error"),
        );
      known.pull = { pr: formatChangeRef(open.ref), head: open.headSha, approved: open.approvedAtHead, changesRequested: open.reviewDecision === "changes_requested" || reviewFailed };
    }
    this.pullsRead.add(t.toLowerCase());
    // A worker's ci wait on this head is due once its checks are done: passed, or, on a ready PR, failed with
    // ci-failed sent (assess), so a macOS loss the clerk holds and re-runs does not count as done.
    if (open.checks === "success" || (open.checks === "failure" && open.draft)) this.state.sent[checksDoneKey(formatChangeRef(open.ref), open.headSha)] ??= this.now;
    // A job re-run on the same head makes its checks not done again, until the clerk sees them finish.
    else if (open.checks === "pending") delete this.state.sent[checksDoneKey(formatChangeRef(open.ref), open.headSha)];
    if (await this.holds.end(ticket, open)) {
      // The rest of this run, the nudge and the watchdog included, sees the ticket in review.
      ticket = { ...ticket, status: "review" };
      if (known !== undefined) known.status = "review";
    }
    if (open.draft) return this.recordStop(ticket, open, "draft");

    const pr = formatChangeRef(open.ref);
    if (ticket.status === "working") {
      this.act(`move ${t} to review (${pr} is open)`);
      if (known !== undefined) known.status = "review";
      if (!this.dry) await this.deps.tracks.setStatus(ticket.ref, "review", { from: ["working"] });
    }
    // Keyed by PR, so a run that failed to write it tries again.
    this.emit(`pr-opened:${pr.toLowerCase()}`, { type: "pr-opened", ticket: t, pr, detail: `${pr} is open for ${t}` });
    this.recordStop(ticket, open, await this.assess(ticket, open, workerLive && workerActivity !== "idle" && workerActivity !== "stalled", workerName));
  }

  /**
   * Keeps where this run stopped at an open PR, for the signal
   * `approved-not-merged` (./signals.ts); it decides nothing. Only an approved
   * PR counts whose checks are green, or, when it is no draft, do not come by
   * themselves. A ticket the clerk holds waits for the owner, so its PR counts
   * only past their go-ahead, when the merge itself was refused.
   */
  private recordStop(ticket: Ticket, pull: LinkedPull, stop: Stop): void {
    if (stop === "merged" || stop === "owner" || (ticket.status === "held" && stop !== "refused")) return;
    if (!isApproved(pull) || !(isGreen(pull) || (!pull.draft && isStuck(pull)))) return;
    this.notMerged.set(formatTicketRef(ticket.ref).toLowerCase(), { pr: formatChangeRef(pull.ref), why: stop });
  }

  /**
   * The macOS re-run (SPEC.md "Pipeline", Merge): on a failing head, reads the
   * newest `ci.yml` run, and when its `Full check (macos-latest)` job got no
   * runner, re-runs it, up to MACOS_RERUNS times per head. `wait` holds the
   * `ci-failed` event this run: the re-run is the fix, or the run is not
   * completed yet. `send` lets `ci-failed` go out, with the detail of the loss
   * after the last re-run when there is one. Each attempt is read at most once, once its run completed.
   */
  private async macosRerun(pr: string, atHead: string, pull: LinkedPull): Promise<MacosOutcome> {
    const read = this.deps.pulls.ciJobs?.bind(this.deps.pulls);
    const rerun = this.deps.pulls.rerunFailedJobs?.bind(this.deps.pulls);
    if (read === undefined || rerun === undefined) return SEND;
    // The first re-run keeps the key it had when there was only one, so a head re-run before an update counts it.
    const rerunKey = (n: number) => (n === 1 ? `macos-rerun:${atHead}` : `macos-rerun:${atHead}:${n}`);
    // The highest re-run keyed counts, so one key aged out of `sent` before the others does not undo the count.
    let reruns = 0;
    for (let n = 1; n <= MACOS_RERUNS; n += 1) if (this.state.sent[rerunKey(n)] !== undefined) reruns = n;
    const attempt = reruns + 1;
    const readKey = `macos-read:${atHead}:${attempt}`;
    if (this.state.sent[readKey] !== undefined) return SEND;
    let run: CiRun | undefined;
    try {
      run = await read(pull.ref, pull.headSha);
    } catch (error) {
      this.note(`${pr}: could not read its CI jobs (${errorReason(error)}); read again next run`);
      return SEND;
    }
    // A head with no ci.yml run has no macOS job to lose: counted, so it is not read again.
    if (run !== undefined && (run.status !== "completed" || run.attempt < attempt)) {
      // The wait is bounded: a run that never completes, or a re-run GitHub never lists, must not hold ci-failed for good.
      // Keyed by the clerk's phase (before or after its re-run), the run and its attempt, so each waits afresh.
      const waitKey = `macos-wait:${atHead}:${attempt}:${run.id}:${run.attempt}`;
      const since = this.state.sent[waitKey] ?? this.now;
      this.state.sent[waitKey] = since;
      if (this.now - since < MACOS_WAIT_MS) return WAIT;
      // Given up on this phase: counted as read, so the head is not read again and nothing is re-run late.
      this.state.sent[readKey] = this.now;
      if (this.state.sent[`ci-failed:${atHead}`] === undefined) {
        this.note(`${pr}: its ci.yml run has not completed in ${MACOS_WAIT_MS / 60_000} minutes; ci-failed sent without waiting longer`);
      }
      return { kind: "send", run };
    }
    this.state.sent[readKey] = this.now;
    if (run === undefined) return SEND;
    if (!runnerLess(run.jobs)) return { kind: "send", run };
    const sha = pull.headSha.slice(0, 7);
    if (reruns >= MACOS_RERUNS) {
      const job = run.jobs.find((j) => j.name === MACOS_JOB);
      return {
        kind: "send",
        detail: `${pr}: GitHub had no runner for ${MACOS_JOB} on ${sha}, ${attempt} times; the clerk re-ran it ${MACOS_RERUNS} times and stops. Run: ${run.url}; job: ${job?.url ?? ""}`,
        run,
      };
    }
    this.act(`re-run ${MACOS_JOB} on ${pr} at ${sha} (no runner, re-run ${attempt} of ${MACOS_RERUNS})`);
    if (this.dry) return WAIT;
    try {
      await rerun(pull.ref, run.id);
    } catch (error) {
      this.note(`${pr}: the macOS re-run failed (${errorReason(error)})`);
      return { kind: "send", run };
    }
    this.state.sent[rerunKey(attempt)] = this.now;
    await this.save();
    return WAIT;
  }

  /** `workerBusy`: a live worker that has not ended its turn, so it may still be running the quality gate. `workerName`: its session. Returns where it stopped. */
  private async assess(ticket: Ticket, pull: LinkedPull, workerBusy: boolean, workerName?: string): Promise<Stop> {
    const t = formatTicketRef(ticket.ref);
    const pr = formatChangeRef(pull.ref);
    const key = pr.toLowerCase();
    const atHead = `${key}:${pull.headSha}`;

    // A blocked PR sends no ci-failed and has no macOS re-run, so a worker's ci wait on it is due once its checks failed.
    const blocked = (stop: Stop): Stop => {
      if (pull.checks === "failure") this.state.sent[checksDoneKey(pr, pull.headSha)] ??= this.now;
      settleAfresh(this.state, pull.ref, this.now);
      this.notReady(key);
      return stop;
    };
    if (pull.closesCount === undefined || pull.closesCount > 1) {
      this.emit(`merge-blocked:several:${key}`, {
        type: "merge-blocked",
        ticket: t,
        pr,
        detail: `${pr} closes ${pull.closesCount ?? "an unknown number of"} issues; Klyro merges only a PR that closes one ticket, so each ticket's merge rules apply`,
      });
      return blocked("closes-several");
    }
    if (pull.defaultBranch === "" || pull.baseRef !== pull.defaultBranch) {
      this.emit(`merge-blocked:base:${key}:${pull.baseRef}`, {
        type: "merge-blocked",
        ticket: t,
        pr,
        detail: `${pr} targets ${pull.baseRef}, not the default branch ${pull.defaultBranch || "(unknown)"}; Klyro merges only into the default branch`,
      });
      return blocked("other-base");
    }
    // After the early returns: activity seen on a run that leaves before the emit would be stored as seen and never sent.
    const activity = this.reviewActivity(key, pull);
    if (pull.conflicting || pull.mergeState === "dirty") {
      this.emit(`conflicts:${atHead}`, {
        type: "conflicts",
        ticket: t,
        pr,
        detail: `${pr} has conflicts with ${pull.baseRef}; the worker must rebase or merge it`,
      });
    }
    if (pull.checks === "failure") {
      const macos = await this.macosRerun(pr, atHead, pull);
      if (macos.kind === "send") {
        this.state.sent[checksDoneKey(pr, pull.headSha)] ??= this.now;
        const sent = this.emit(`ci-failed:${atHead}`, { type: "ci-failed", ticket: t, pr, detail: macos.detail ?? `${pr}: checks failed on ${pull.headSha.slice(0, 7)}` });
        // Only the run read for this send, and only an Actions run of the PR's own repo: the event's detail text is never read for a URL.
        const url = sent && macos.run !== undefined ? ciRunHref(macos.run.url, pr) : undefined;
        if (url !== undefined) this.ciRunsFound.push({ ticket: t, run: { pr, head: pull.headSha, url, at: this.now } });
      }
    }
    // Keyed by the newest writer's changes-requested review seen too, so a new one on the same head wakes the worker again.
    const reviewKey = `changes-requested:${atHead}:${this.state.reviewSeen[key]?.review || "-"}`;
    const reviewNew =
      pull.reviewDecision === "changes_requested" &&
      this.emit(reviewKey, {
        type: "changes-requested",
        ticket: t,
        pr,
        detail: `${pr}: a reviewer asked for changes`,
      });
    // New or reopened review threads wake the worker whatever GitHub's decision, unless the review event above already does.
    if (!reviewNew && (activity.added.length > 0 || activity.reopened.length > 0)) {
      const parts = [
        ...(activity.added.length > 0 ? [`new ${activity.added.join(", ")}`] : []),
        ...(activity.reopened.length > 0 ? [`reopened ${activity.reopened.join(", ")}`] : []),
      ];
      this.emit(`changes-requested:${key}:activity:${this.state.reviewSeen[key]?.markAt ?? this.now}`, {
        type: "changes-requested",
        ticket: t,
        pr,
        detail: `${pr}: review threads need the worker on ${pull.headSha.slice(0, 7)}: ${parts.join("; ")}; fix each or contest it in its thread. ${FIX_IS_FIXED}`,
      });
    }
    // Held review findings: act on the owner's signed answers first, then ask about any new one on this head.
    // A failure here is noted and never keeps this run from the PR's merge and gate checks below.
    try {
      await this.held.act(t, pull, workerName);
      await this.held.check(t, pull, workerName);
    } catch (error) {
      this.note(`${pr}: held review findings were not handled (${errorReason(error)}); tried next run`);
    }

    const green = isGreen(pull);
    const gateGaps = this.gateGaps(pull);
    // The brief is read only where the answer matters: the switch is on and the head is green.
    const scenario: ScenarioCheck = this.switches.scenarioBeforeMerge && green ? await this.scenario(ticket, pull, false) : { state: "not-needed" };
    // Every condition but the merge state itself is in `unmet`: a new one added there or here is part of each check below.
    const { approved, mergeable, unmet } = readiness(pull, gateGaps, scenario.state === "missing" ? [{ why: "scenario not passed" }] : []);
    this.watchGate(t, pr, pull, gateGaps, green, workerBusy);
    // The worker runs the scenario after the quality gate, so its wait starts there.
    this.watchScenario(t, pr, pull, scenario, green && gateGaps.length === 0, workerBusy);
    const waitsOnReview = ticket.status === "review" && green && !approved && !pull.conflicting && pull.mergeState !== "dirty" && gateGaps.length === 0;
    const waitsOnOwner = await this.ownerMerge(ticket, pull, gateGaps, scenario);
    // The owner's answer or merge is awaited, not the manager: the wait starts over once it is there.
    const waitsOnManager = waitsOnReview && !waitsOnOwner && !(await this.findingQuestionOpen(pr, pull.headSha));
    this.watchReview(t, pr, pull, waitsOnManager, scenario, workerBusy);

    if (unmet.length > 0 || !mergeable) {
      const stop = notReadyCode(pull, gateGaps, scenario);
      const wasReady = this.state.readySince[key]?.head === pull.headSha;
      // Only GitHub's merge state is missing. Nothing merges on this read, and the timers stay as they are; Clerk.run reads the PR again shortly, a few times.
      // `scenario()` has already noted a failed read, and that PR waits for the next run.
      if (notReadyTimer(this.state, pull, { approved, green, mergeable, unmet }, this.now) === "kept") {
        if (scenario.state !== "unread") this.mergeStateWaits.set(key, { pr, ticket });
        return stop;
      }
      // A PR that lacks only the gate or the scenario is never stuck: it is green (so its checks are not
      // "none") and mergeable (so not "blocked").
      const stuck = approved && isStuck(pull);
      this.watchStuck(t, pr, pull, stuck);
      if (wasReady) this.note(`${pr}: no longer ready (${unmet[0]?.why ?? `merge state ${pull.mergeState}`}); its settle time starts over`);
      this.notReady(key, stuck);
      return stop;
    }
    delete this.state.blockedSince[key];
    // Not read this run, so nothing is known: wait for the next one.
    if (scenario.state === "unread") return "unread";

    const settle = settled(this.state, pull, this.now);
    if (!settle.settled) {
      this.note(settle.note);
      return "settling";
    }

    // A ticket that ships nothing never merges a PR, whatever path it would take.
    let shipsRead;
    try {
      shipsRead = await this.readBrief(ticket.ref);
    } catch (error) {
      this.note(`${pr}: could not read ${t}'s brief to check its ships: line (${(error as Error).message}); not merged this run`);
      return "unread";
    }
    if (shipsRead.brief?.ships === "none") {
      this.emit(`merge-blocked:ships-none:${key}`, {
        type: "merge-blocked",
        ticket: t,
        pr,
        detail: `${pr} is open for ${t}, whose brief says ships: none; Klyro does not merge it. Close the PR, or remove the line with klyro brief write`,
      });
      settleAfresh(this.state, pull.ref, this.now);
      this.notReady(key);
      return "ships-none";
    }

    const files = await this.fileChecks(ticket, pull);
    if (files === undefined) return "unread";
    // The scenario is checked against this run's read of the brief right before
    // the question, or, for a held ticket whose head was asked about already,
    // only once the answer lets it merge.
    const asked = ticket.status === "held" && this.state.sent[mergeQuestionKey(pr, pull.headSha)] !== undefined;
    const beforeQuestion = asked ? scenario : await this.recheckScenario(ticket, pull, workerBusy);
    if (!letsMerge(beforeQuestion)) return scenarioCode(beforeQuestion);
    // The gate this merge skips, for its record: nobody is asked with autoMerge on, unless something else holds the PR.
    let skipped: SkippedGate | undefined = "autoMerge";
    if (!this.switches.autoMerge || ticket.askBeforeMerge || filesHold(files) || (await this.waitsForAnswer(ticket, pull))) {
      // `klyro ticket approve-merge` is an unsigned go-ahead: it counts only where the track does not require signatures.
      const cliApproved =
        this.state.approvals[approvalKey(pr, pull.headSha)] !== undefined && (this.deps.inbox === undefined || !this.switches.requireSignature);
      if (cliApproved) {
        // Without an inbox no answer can be signed, so there is no signature to skip.
        skipped = this.deps.inbox === undefined ? undefined : "requireSignature";
      } else {
        if (this.deps.inbox === undefined) {
          await this.askOwner(ticket, pull, undefined, files);
          return "owner";
        }
        const answer = await this.askInbox(ticket, pull, files, beforeQuestion.state === "passed");
        if (answer === "owner" || answer === "unread") return answer;
        skipped = answer === "signed" ? undefined : "requireSignature";
      }
    }
    if (asked) {
      const beforeMerge = await this.recheckScenario(ticket, pull, workerBusy);
      if (!letsMerge(beforeMerge)) return scenarioCode(beforeMerge);
    }
    return this.merge(ticket, pull, skipped, files.excepted);
  }

  /**
   * Whether a PR merges only on the owner's answer about this head: its held
   * ticket's owner was asked about it, or said "Hold it" in this hold, about
   * any head. Neither a gate loosened since nor a new head merges past that. A
   * ticket back in review waits only for a "Hold it" about this head that the
   * clerk has yet to act on.
   */
  private async waitsForAnswer(ticket: Ticket, pull: LinkedPull): Promise<boolean> {
    if (this.deps.inbox === undefined) return false;
    if (ticket.status !== "held") return (await this.holds.holdDue(pull)) !== undefined;
    const hold = this.state.heldForMerge[formatTicketRef(ticket.ref).toLowerCase()];
    if (hold !== undefined && (await this.holds.saidHold(hold, await this.holds.questions(pull)))) return true;
    const question = await this.deps.inbox.store.latest(mergeQuestionId(pull));
    return question !== undefined && question.status !== "withdrawn";
  }

  /** What the PR's files hold for this track (`pullFileChecks`); undefined, with a note, when they could not be read. */
  private async fileChecks(ticket: Ticket, pull: LinkedPull): Promise<FileChecks | undefined> {
    const read = await pullFileChecks(this.deps.pulls, this.state, pull, this.now, {
      // The extras of Klyro's own repo apply when either the PR's or the ticket's repo is it.
      repos: [changeRepo(pull.ref), ticketRepo(ticket.ref)],
      holdDependencies: this.switches.holdNewDependencies,
      sensitivePaths: this.deps.sensitivePaths ?? [],
      sensitiveExcept: this.deps.gates?.sensitiveExcept ?? [],
    });
    if (read.files === undefined) this.note(read.note);
    return read.files;
  }

  /**
   * Whether the brief's scenario passed on this head, for a track with
   * `scenarioBeforeMerge` on. The brief comes from the issue, not from the
   * worker, and counts only while the owner was its last editor: anyone who
   * could edit the issue could otherwise take the scenario out.
   *
   * Once nothing is missing on a head, later runs use what was read then.
   * `fresh` checks this run's read of the brief whatever is known: the clerk
   * does so right before it asks for a merge and before it merges, so an edit
   * made before this run is still seen.
   */
  private async scenario(ticket: Ticket, pull: LinkedPull, fresh: boolean): Promise<ScenarioCheck> {
    const t = formatTicketRef(ticket.ref);
    const key = formatChangeRef(pull.ref).toLowerCase();
    const kept = this.state.scenarios[key];
    if (!fresh && kept !== undefined && kept.head === pull.headSha) {
      const result = this.scenarioResult(pull, kept.digest);
      if (result.state !== "missing") return result;
    }
    // Only a brief read and trusted below is kept.
    delete this.state.scenarios[key];
    let read;
    try {
      read = await this.readBrief(ticket.ref);
    } catch (error) {
      this.note(`${formatChangeRef(pull.ref)}: could not read ${t}'s brief to check its scenario (${(error as Error).message}); not merged this run`);
      return { state: "unread" };
    }
    if (read.brief === undefined) {
      const why = read.problem === undefined ? `${t} has no brief` : `${t}'s brief cannot be read`;
      return { state: "missing", cause: "brief", why: `${why}, so whether it has a scenario is unknown; write the brief with \`klyro brief write\`` };
    }
    if (read.review === "untrusted") {
      return { state: "missing", cause: "untrusted", why: `someone other than the owner last edited ${t}, so its scenario cannot be trusted; check the brief and write it again with \`klyro brief write\`, the same text if it is right as it stands` };
    }
    const text = read.brief.sections.Scenario;
    const digest = text === "" ? "" : scenarioDigest(text);
    this.state.scenarios[key] = { head: pull.headSha, at: this.now, digest };
    return this.scenarioResult(pull, digest);
  }

  /**
   * The scenario of a PR that is otherwise ready to merge, checked against
   * this run's read of the brief. One that went missing is reported,
   * and the PR starts its settle window over.
   */
  private async recheckScenario(ticket: Ticket, pull: LinkedPull, workerBusy: boolean): Promise<ScenarioCheck> {
    if (!this.switches.scenarioBeforeMerge) return { state: "not-needed" };
    const scenario = await this.scenario(ticket, pull, true);
    if (scenario.state === "missing") {
      const pr = formatChangeRef(pull.ref);
      this.watchScenario(formatTicketRef(ticket.ref), pr, pull, scenario, true, workerBusy);
      settleAfresh(this.state, pull.ref, this.now);
      this.notReady(pr.toLowerCase());
    }
    return scenario;
  }

  private scenarioResult(pull: LinkedPull, digest: string): ScenarioCheck {
    if (digest === "") return { state: "not-needed" };
    const gap = scenarioGap(pull.statuses, this.viewer, digest);
    if (gap === undefined) return { state: "passed" };
    return {
      state: "missing",
      cause: digest,
      why: `${gap}; the worker has a fresh helper run the brief's scenario on this head, then runs \`klyro check report --kind scenario\``,
    };
  }

  /**
   * Asks the owner in the inbox whether to merge this PR at this head, and
   * reads the answer. Returns whether the answer is signed when a settled one
   * says merge (always signed where the track requires it); otherwise
   * "owner", and the ticket is held and waits, or "unread" when the brief's
   * risk could not be read and nothing was asked.
   * A question the inbox refuses is raised to the owner (the Now page) and to
   * the manager, and is asked again next run; the ticket is then not held.
   */
  private async askInbox(ticket: Ticket, pull: LinkedPull, files: FileChecks, scenarioPassed: boolean): Promise<"signed" | "unsigned" | "owner" | "unread"> {
    const inbox = this.deps.inbox;
    if (inbox === undefined) return "owner";
    const t = formatTicketRef(ticket.ref);
    const pr = formatChangeRef(pull.ref);
    const base = mergeQuestionId(pull);
    // A "Hold it" to act on comes first, whatever was posted after it: the hold is made for that answer, and counts from it.
    let decision = (await this.holds.holdDue(pull)) ?? (await inbox.store.latest(base));
    // Set when an earlier question under this id was settled and must be asked again.
    let askAgain = decision !== undefined && (decision.status === "withdrawn" || decision.acted !== undefined);
    /** An answer other than "merge" to mark acted on, once the ticket is held for it. */
    let toMark: { readonly id: string; readonly chosen: string } | undefined;

    if (decision?.status === "answered" && decision.answer !== undefined) {
      const view = await inbox.viewOf(decision);
      const chosen = decision.answer.chosen;
      if (!view.settled) {
        this.note(
          `${pr}: the answer to ${decision.posted.id} is not signed (${view.signature.state === "invalid" ? view.signature.why : "no signature"}); answer it again on the inbox page`,
        );
      } else if (chosen === "merge") {
        if (view.signature.state !== "signed" && this.switches.requireSignature) {
          // The inbox read a gate loosened after this run read it: the next run reads it again and records its source.
          this.note(`${pr}: the answer to ${decision.posted.id} is not signed, and requireSignature was on when this run started; read again next run`);
          return "owner";
        }
        // Marked before the merge: a merge that fails is tried again on the same answer.
        if (!this.dry && decision.acted === undefined) await inbox.store.acted(decision.posted.id, "merge");
        return view.signature.state === "signed" ? "signed" : "unsigned";
      } else if (decision.acted === undefined) {
        this.act(`keep ${t} held: you answered ${decision.posted.id} with "${chosen}"`);
        toMark = { id: decision.posted.id, chosen };
      } else if (ticket.status === "held") {
        // A hold from before questions were recorded learns its own here, so the Now page knows the owner answered it.
        if (decision.posted.id === base) await this.recordQuestion(t, base);
        return "owner";
      } else {
        // The owner set a held ticket back to review: ask again.
        askAgain = true;
      }
    }

    // Any session can post under the next suffix of this chain, so only the id itself or a post made here is recorded.
    let question = decision?.posted.id === base ? base : undefined;
    if (decision === undefined || askAgain) {
      let risk: RiskOutcome;
      if (!this.dry) {
        const read = await this.readRisk(ticket, pull);
        if (read === "unread") return "unread";
        risk = read;
      }
      this.act(`ask in the inbox whether to merge ${pr}`);
      try {
        if (!this.dry) {
          const post = await inbox.post(this.mergeQuestion(ticket, pull, base, files, scenarioPassed, risk), { clerk: true, fresh: askAgain });
          decision = post.decision;
          question = post.created || decision.posted.id === base ? decision.posted.id : undefined;
        }
      } catch (error) {
        this.questionFailed(t, pr, pull, errorReason(error));
        return "owner";
      }
    }
    // Held because of a "Hold it" given while the ticket was in review: the hold counts from that answer, so it is one of this hold (saidHold).
    const answer = askAgain ? undefined : decision?.answer;
    await this.askOwner(ticket, pull, decision?.posted.id, files, question, answer?.chosen === "hold" ? Date.parse(answer.at) : undefined);
    // Only now: marked before a move that fails, it would read as a hold the owner has since ended.
    if (toMark !== undefined && !this.dry) await inbox.store.acted(toMark.id, toMark.chosen);
    return "owner";
  }

  /**
   * A merge question the inbox refused: noted in the log, told to the manager
   * once per head, and raised to the owner until a run posts it. No approval
   * and no hold follow from it, so a PR can never merge on a failed question.
   */
  private questionFailed(t: string, pr: string, pull: LinkedPull, reason: string): void {
    this.note(`${pr}: the merge question could not be posted (${reason}); asked again next run`);
    const text = failedQuestionText(pr, t, reason);
    this.emit(`merge-blocked:question:${pr.toLowerCase()}:${pull.headSha}`, {
      type: "merge-blocked",
      ticket: t,
      pr,
      detail: `${text}; the clerk asks again each run`,
    });
    this.state.escalated[`merge-question:${pr.toLowerCase()}:${pull.headSha}`] = {
      track: formatTicketRef(this.track),
      ticket: t,
      session: CLERK_SESSION,
      state: "merge-question-failed",
      since: this.now,
      at: this.now,
      text,
      reason,
    };
  }

  /**
   * The brief's risk for the merge question, read fresh. A brief that cannot
   * be read or that someone other than the owner last edited (or removed)
   * gives an unknown risk, whatever its text says: only a level from the
   * closed set and fixed words reach the question. "unread" when a read
   * failed, so nothing is asked this run.
   */
  private async readRisk(ticket: Ticket, pull: LinkedPull): Promise<RiskOutcome | "unread"> {
    const t = formatTicketRef(ticket.ref);
    const pr = formatChangeRef(pull.ref);
    let read;
    try {
      read = await this.readBrief(ticket.ref);
    } catch (error) {
      this.note(`${pr}: could not read ${t}'s brief to check its risk (${(error as Error).message}); not asked this run`);
      return "unread";
    }
    if (read.problem !== undefined) return { unknown: `${t}'s brief cannot be read` };
    if (read.review === "untrusted" || (read.brief === undefined && read.editedByOther === true)) return { unknown: `someone other than the owner last edited ${t}` };
    const level = read.brief?.risk;
    if (level === undefined) return undefined;
    try {
      return { level, rollback: hasRollbackSection(await this.deps.pulls.body(pull.ref)) };
    } catch (error) {
      this.note(`${pr}: could not read its body to check its ## Rollback section (${(error as Error).message}); not asked this run`);
      return "unread";
    }
  }

  /** Why a merge waits for the owner, as a clause. */
  private holdReason(ticket: Ticket, files: FileChecks): string {
    if (ticket.askBeforeMerge) return `${formatTicketRef(ticket.ref)} is labelled ${marksFor(ticket.ref.provider).askBeforeMerge}`;
    const dependencies =
      files.dependencies.length === 0
        ? undefined
        : `adds or changes ${dependencyCount(files.dependencies) === 1 ? "a dependency" : `${dependencyCount(files.dependencies)} dependencies`} (hold_new_dependencies is on)`;
    const n = files.sensitive.length;
    // The sensitive-path gate asks whatever the switches say, so it comes before them; dependencies it holds too are named with it.
    if (n > 0 || files.capped) {
      const paths =
        n > 0
          ? `it changes ${n} sensitive ${n === 1 ? "file" : "files"}${files.capped ? `, and its file list may be cut off at ${MAX_PULL_FILES}` : ""}`
          : `it lists ${MAX_PULL_FILES} files or more, so its file list may be cut off and hide a sensitive file`;
      return dependencies === undefined ? paths : `${paths}, and it ${dependencies}`;
    }
    if (!this.switches.autoMerge) return `auto_merge is off on the track ${formatTicketRef(this.track)}`;
    return dependencies === undefined ? "Klyro already asked you about this PR" : `it ${dependencies}`;
  }

  private mergeQuestion(ticket: Ticket, pull: LinkedPull, id: string, files: FileChecks, scenarioPassed: boolean, risk: RiskOutcome): Record<string, unknown> {
    const t = formatTicketRef(ticket.ref);
    const pr = formatChangeRef(pull.ref);
    const why = this.holdReason(ticket, files);
    const riskTag = risk === undefined ? "" : "level" in risk ? ` (risk: ${risk.level})` : " (risk unknown)";
    const riskFacts =
      risk === undefined
        ? []
        : "level" in risk
          ? [{ fact: `The brief marks this change risk: ${risk.level}; the PR body has ${risk.rollback ? "a" : "no"} ## Rollback section`, source: pull.url }]
          : [{ fact: `The brief's risk is unknown: ${risk.unknown}`, source: ticket.url }];
    // Every fact that is not a dependency fact goes here; the dependency facts get the room left.
    const fixed = [
      ...pullFacts(pull),
      ...(this.switches.qualityGate
        ? [{ fact: "Klyro's security gate, code review and proof passed on this head (klyro/security, klyro/review, klyro/proof)", source: `${pull.url}#security-and-review` }]
        : []),
      ...(scenarioPassed ? [{ fact: "The brief's scenario passed on this head (klyro/scenario)", source: `${pull.url}#security-and-review` }] : []),
      ...riskFacts,
    ];
    return {
      id,
      track: formatTicketRef(this.track),
      ticket: t,
      pr,
      session: "clerk",
      kind: "approval",
      question: `Merge ${pr} for ${t}${riskTag} into ${pull.baseRef}?`,
      why: `${why}, so Klyro merges only with your go-ahead.`,
      evidence: mergeEvidence(fixed, files.dependencies, `${pull.url}/files`, { files: files.sensitive, capped: files.capped }),
      options: [
        {
          id: "merge",
          label: "Merge it",
          effect: `The clerk squash-merges ${pr} at ${pull.headSha.slice(0, 7)} on its next run and closes ${t}.`,
          example: `${t} moves to done within about ten minutes.`,
        },
        {
          id: "hold",
          label: "Hold it",
          effect: `${pr} stays open and ${t} stays held until you set it back to review.`,
          example: `You look at the change yourself first, then set the ticket back to ${marksFor(ticket.ref.provider).status("review")} to be asked again.`,
        },
      ],
      recommended: "merge",
      recommendedBecause: "It is green, approved on its head and has settled; nothing the clerk checks stands in the way.",
      meanwhile: "The ticket stays held while this head can merge. A new push, a conflict or requested changes withdraws this question and moves the ticket back to review; the clerk asks again when the PR is ready.",
      askFirst: "merge",
    };
  }

  /** Withdraws the clerk's merge questions for this PR that were asked about another head, or about a PR that is gone. */
  private async withdrawStaleMergeQuestions(pull: LinkedPull, reason: string, all = false): Promise<void> {
    const inbox = this.deps.inbox;
    if (inbox === undefined || this.dry) return;
    let questions: Decision[];
    try {
      questions = await this.holds.questions(pull);
    } catch (error) {
      // An open PR comes here again on each run, and one about to merge without asking reads its questions again, so the rest of this run goes on.
      if (all) throw error;
      this.note(`${formatChangeRef(pull.ref)}: its merge questions could not be read (${errorReason(error)}); stale ones are withdrawn next run`);
      return;
    }
    for (const decision of questions) {
      if (decision.status === "withdrawn" || decision.acted !== undefined) continue;
      if (!all && asksAboutHead(decision.posted.id, pull)) continue;
      this.act(`withdraw ${decision.posted.id}: ${reason}`);
      await inbox.store.withdraw(decision.posted.id, reason);
    }
  }

  /**
   * Tells the manager once per head that the quality gate has not passed, but
   * only when the worker cannot be on it: once CI is green, and either no live
   * worker is busy or the head has waited GATE_REPORT_MS. A push the worker is
   * still scanning and reviewing wakes no one.
   */
  private watchGate(t: string, pr: string, pull: LinkedPull, gaps: readonly string[], green: boolean, workerBusy: boolean): void {
    const key = pr.toLowerCase();
    if (!this.gateOverdue(key, pull, green && gaps.length > 0, workerBusy)) return;
    this.emit(`quality-gate-missing:${key}:${pull.headSha}`, {
      type: "quality-gate-missing",
      ticket: t,
      pr,
      detail: `${pr}: the quality gate has not passed on ${pull.headSha.slice(0, 7)} (${gaps.join("; ")}); the worker runs \`klyro check scan\`, the security and code reviews, \`klyro prove\`, and \`klyro check report\` for this head`,
    });
  }

  /** The same for the brief's scenario, once per head and cause, and only while it is `due`: the head is green and past the quality gate. */
  private watchScenario(t: string, pr: string, pull: LinkedPull, scenario: ScenarioCheck, due: boolean, workerBusy: boolean): void {
    // An unread brief says nothing about the scenario: keep its wait as it is.
    if (scenario.state === "unread") return;
    const key = pr.toLowerCase();
    const sentKey = (cause: string) => `scenario-missing:${key}:${pull.headSha}:${cause}`;
    // A cause that went away is told again if it comes back.
    const told = this.state.scenarioTold[key];
    if (due && told !== undefined && told.head === pull.headSha && !(scenario.state === "missing" && scenario.cause === told.cause)) {
      delete this.state.sent[sentKey(told.cause)];
      delete this.state.scenarioTold[key];
    }
    if (!this.gateOverdue(`${key}#scenario`, pull, due && scenario.state === "missing", workerBusy) || scenario.state !== "missing") return;
    this.state.scenarioTold[key] = { head: pull.headSha, at: this.now, cause: scenario.cause };
    this.emit(sentKey(scenario.cause), {
      type: "scenario-missing",
      ticket: t,
      pr,
      detail: `${pr}: the scenario has not passed on ${pull.headSha.slice(0, 7)}: ${scenario.why}`,
    });
  }

  /** Whether a gate that is `missing` on this head is due a report: its worker is not busy, or it has waited GATE_REPORT_MS. */
  private gateOverdue(key: string, pull: LinkedPull, missing: boolean, workerBusy: boolean): boolean {
    if (!missing) {
      delete this.state.gateMissingSince[key];
      return false;
    }
    let since = this.state.gateMissingSince[key];
    if (since === undefined || since.head !== pull.headSha) since = this.state.gateMissingSince[key] = { head: pull.headSha, since: this.now };
    return !workerBusy || this.now - since.since >= GATE_REPORT_MS;
  }

  /** The gaps of the PR's quality gate, none on a track with the gate off. */
  private gateGaps(pull: LinkedPull): readonly string[] {
    return this.switches.qualityGate ? qualityGateGaps(pull, this.viewer, this.deps.checksApp ?? null) : [];
  }

  /**
   * Keeps the ticket's owner-merge item when this run could not judge its PR:
   * it did not read the PR, or stopped before the item was decided and what it
   * read of the PR, on the item's own head, does not speak against it. `error`
   * is what following the ticket threw: a refused PR was read, and only one
   * refused for reviews that could not all be read may still wait for the owner.
   */
  keepOwnerMerge(ticket: Ticket, error?: unknown): void {
    if (ticket.closed || ticket.status !== "review") return;
    const refused = error instanceof ChangeRefusedError ? error : undefined;
    if (refused !== undefined && refused.code !== "too-many-reviews") return;
    const t = formatTicketRef(ticket.ref).toLowerCase();
    const progress = this.ownerMergeProgress.get(t);
    if (progress !== undefined && progress.state !== "read") return;
    const pull = progress?.pull;
    if (pull !== undefined && mayWaitForOwner(pull, this.gateGaps(pull)) === "no") return;
    const seen = refused !== undefined ? { ref: refused.change, headSha: refused.headSha } : pull;
    const track = formatTicketRef(this.track).toLowerCase();
    for (const [key, entry] of Object.entries(this.state.escalated)) {
      if (!isOwnerMergeKey(key) || entry.track.toLowerCase() !== track || entry.ticket?.toLowerCase() !== t) continue;
      if (seen === undefined || key === ownerMergeKey(formatChangeRef(seen.ref), seen.headSha)) this.ownerMerges.add(key);
    }
  }

  /**
   * Writes the owner's Inbox item for a PR that waits for nothing but their
   * own merge on GitHub (owner-merge.ts), and returns whether it is there. The
   * threads, and then the brief, are read only when all before them holds.
   * What this run could not judge keeps an item that is there and makes none.
   */
  private async ownerMerge(ticket: Ticket, pull: LinkedPull, gateGaps: readonly string[], scenario: ScenarioCheck): Promise<boolean> {
    const t = formatTicketRef(ticket.ref);
    const pr = formatChangeRef(pull.ref);
    const key = ownerMergeKey(pr, pull.headSha);
    this.ownerMergeProgress.set(t.toLowerCase(), { state: "decided" });
    const kept = (): boolean => {
      if (this.state.escalated[key] === undefined) return false;
      this.ownerMerges.add(key);
      return true;
    };
    const may = mayWaitForOwner(pull, gateGaps);
    if (ticket.status !== "review" || may === "no" || scenario.state === "missing") return false;
    if (may === "unknown" || scenario.state === "unread") return kept();
    const { findingThreads } = this.deps.pulls;
    if (findingThreads === undefined) return false;
    let read: FindingThreadsRead;
    try {
      read = await findingThreads.call(this.deps.pulls, pull.ref);
    } catch (error) {
      this.note(`${pr}: review threads could not be read (${errorReason(error)}); whether it waits for your own merge is checked next run`);
      return kept();
    }
    if (read.headSha !== pull.headSha) return kept();
    const accepted = acceptedOnly(pull, read);
    if (accepted === undefined) return false;
    try {
      if ((await this.readBrief(ticket.ref)).brief?.ships === "none") return false;
    } catch (error) {
      this.note(`${pr}: could not read ${t}'s brief to check its ships: line (${errorReason(error)}); whether it waits for your own merge is checked next run`);
      return kept();
    }
    const byOwner = await this.held.acceptedByOwner(pull.ref, accepted);
    this.state.escalated[key] = {
      track: formatTicketRef(this.track),
      ticket: t,
      session: CLERK_SESSION,
      since: this.state.escalated[key]?.since ?? this.now,
      at: this.now,
      ...ownerMergeEntry(pull, { accepted, byOwner, mayBypass: read.viewerMayBypassRules === true }),
    };
    this.ownerMerges.add(key);
    return true;
  }

  /** Whether a held-finding question about this head of the PR is open for the owner. A failed read counts as none, with a note. */
  private async findingQuestionOpen(pr: string, head: string): Promise<boolean> {
    const inbox = this.deps.inbox;
    if (inbox === undefined) return false;
    const tag = findingHeadTag(pr, head);
    try {
      return (await inbox.store.list({ pr })).some((d) => d.status === "open" && isClerkFindingQuestion(d) && parseFindingQuestionId(d.posted.id)?.headTag === tag);
    } catch (error) {
      this.note(`${pr}: held-finding questions could not be read (${errorReason(error)}); its review wait goes on as with none`);
      return false;
    }
  }

  /**
   * Tells the manager once per head that a green PR in review, past its gates,
   * has had no approval on its head for REVIEW_STUCK_MS while its worker is not
   * working. While it still stands, a manager that listens gets one reminder
   * ESCALATE_MS later, and the Health page names the PR another ESCALATE_MS
   * after that, or at once while no manager listens (`managerKey`); the owner
   * gets no Inbox item. `waiting` is everything but the scenario, which is
   * checked here: an unread scenario keeps the wait as it is and says nothing
   * this run.
   */
  private watchReview(t: string, pr: string, pull: LinkedPull, waiting: boolean, scenario: ScenarioCheck, workerBusy: boolean): void {
    const key = pr.toLowerCase();
    const timer = `${key}#review`;
    if (waiting && scenario.state === "unread") {
      this.reviewWaits.add(timer);
      return;
    }
    if (!waiting || scenario.state === "missing") {
      delete this.state.gateMissingSince[timer];
      return;
    }
    this.reviewWaits.add(timer);
    let since = this.state.gateMissingSince[timer];
    // New review activity on the same head (a review, a thread, a reopen) restarts the wait, so it can be told again.
    const markAt = this.state.reviewSeen[key]?.markAt ?? 0;
    if (since === undefined || since.head !== pull.headSha || since.since < markAt) {
      since = this.state.gateMissingSince[timer] = { head: pull.headSha, since: this.now };
    }
    if (workerBusy) return;
    const sentKey = markAt === 0 ? `review-stuck:${key}:${pull.headSha}` : `review-stuck:${key}:${pull.headSha}:${markAt}`;
    const sha7 = pull.headSha.slice(0, 7);
    const review = REVIEW_WORDS[pull.reviewDecision];
    const detail = `${pr} is green on ${sha7} and ${pull.approvedAtHead ? "approved on that head, but GitHub has not counted it as approved" : "has had no approval on that head"} for ${Math.round((this.now - since.since) / 60_000)} minutes (${review}); ${t}'s worker is not working on it. Have the worker fix each confirmed finding, or contest it in its thread, or in a PR comment quoting its id when it has no thread. ${FIX_IS_FIXED}`;
    const event = { type: "review-stuck", ticket: t, pr } as const;
    const waitedAt = since.since + REVIEW_STUCK_MS;
    let sent = this.state.sent[sentKey];
    if (sent === undefined) {
      if (this.now < waitedAt) return;
      this.emit(sentKey, { ...event, detail });
      sent = this.now;
    }
    // A wait that started over after the event (a hold, a draft) gets its full time again before anything follows.
    const due = Math.max(sent, waitedAt);
    const track = formatTicketRef(this.track);
    let why = `no manager is listening on ${track}`;
    if (managerOf(this.sessions, track).listening) {
      const reminder = `${sentKey}:reminded`;
      const reminded = this.state.sent[reminder];
      if (reminded === undefined) {
        if (this.now >= due + ESCALATE_MS) this.emit(reminder, { ...event, detail: `${REMINDER}${detail}` });
        return;
      }
      if (this.now < Math.max(reminded, waitedAt) + ESCALATE_MS) return;
      why = `the manager has not cleared it in ${duration(this.now - due)}, though Klyro reminded it`;
    } else if (this.now < due) return;
    this.state.escalated[managerKey(sentKey)] = {
      track,
      ticket: t,
      session: CLERK_SESSION,
      state: "review-stuck",
      since: since.since,
      at: this.now,
      text: `${reviewStuckText(pr, t, sha7, review, { approvedOnHead: pull.approvedAtHead })}; ${why}`,
    };
  }

  /**
   * Compares this run's review activity on a PR with the last run's, in
   * `reviewSeen`, and records it. Reports the ids of new trusted threads, on
   * any head, and of threads reopened since they were seen resolved; a
   * new writer changes-requested review only moves `markAt`, since the review
   * event's own key tells it apart. The first run that sees
   * a PR reports nothing, so a fresh state does not flood events.
   */
  private reviewActivity(key: string, pull: LinkedPull): { added: string[]; reopened: string[] } {
    const threads = pull.reviewThreads ?? [];
    const last = pull.lastChangesReview;
    const entry = this.state.reviewSeen[key];
    const result = { added: [] as string[], reopened: [] as string[] };
    if (entry === undefined) {
      this.state.reviewSeen[key] = {
        at: this.now,
        review: last?.id ?? "",
        reviewAt: last?.at ?? "",
        threads: threads.map((th) => th.id),
        resolved: threads.filter((th) => th.resolved).map((th) => th.id),
        markAt: 0,
      };
      return result;
    }
    // An id change with an older or equal time is a writer's newer verdict exposing an older review, not a new one.
    const newReview = last !== undefined && last.id !== entry.review && laterThan(last.at, entry.reviewAt);
    const seen = new Set(entry.threads);
    const resolved = new Set(entry.resolved);
    const viewer = this.viewer.toLowerCase();
    for (const th of threads) {
      if (!seen.has(th.id)) {
        if (!th.resolved && th.trusted && th.author.toLowerCase() !== viewer) result.added.push(th.id);
        seen.add(th.id);
      }
      if (th.resolved) {
        resolved.add(th.id);
      } else if (resolved.delete(th.id)) {
        result.reopened.push(th.id);
      }
    }
    if (newReview || result.added.length > 0 || result.reopened.length > 0) entry.markAt = this.now;
    entry.threads = [...seen];
    entry.resolved = [...resolved];
    entry.at = this.now;
    // Keep the newest review seen: an approval that exposes an older change request must not key a new event.
    if (newReview) {
      entry.review = last.id;
      entry.reviewAt = last.at;
    }
    return result;
  }

  private notReady(key: string, keepBlocked = false): void {
    delete this.state.readySince[key];
    if (!keepBlocked) delete this.state.blockedSince[key];
  }

  /**
   * An approved PR that cannot go on by itself is reported once it has waited
   * a while: GitHub keeps blocking it though it is green, or no check ever
   * reported on it (a repo without CI never merges through Klyro).
   */
  private watchStuck(t: string, pr: string, pull: LinkedPull, stuck: boolean): void {
    const key = pr.toLowerCase();
    if (!stuck) return;
    const since = this.state.blockedSince[key];
    if (since === undefined || since.head !== pull.headSha) {
      this.state.blockedSince[key] = { head: pull.headSha, since: this.now };
      return;
    }
    if (this.now - since.since >= BLOCKED_REPORT_MS) {
      this.emit(`merge-blocked:state:${key}:${pull.headSha}`, {
        type: "merge-blocked",
        ticket: t,
        pr,
        detail:
          pull.checks === "none"
            ? `${pr} is approved but no check has reported on it; Klyro merges only a PR whose checks passed`
            : `${pr} is approved${pull.checks === "pending" ? " with checks still pending" : " and green"} but GitHub has blocked the merge for ${Math.round((this.now - since.since) / 60_000)} minutes; a required check or review may be missing`,
      });
    }
  }

  /** Records a new merge question on a hold the clerk already has. */
  private async recordQuestion(t: string, question: string): Promise<void> {
    const hold = this.state.heldForMerge[t.toLowerCase()];
    if (this.dry || hold === undefined || hold.question === question) return;
    hold.question = question;
    // Saved at once: a later run could not tell a suffixed id is the clerk's own.
    await this.save();
  }

  /** `question`: the merge question to record on the hold, only when the clerk can tell it is its own. `since`: when a new hold began, if not now. */
  private async askOwner(ticket: Ticket, pull: LinkedPull, decisionId: string | undefined, files: FileChecks, question?: string, since = this.now): Promise<void> {
    const t = formatTicketRef(ticket.ref);
    const pr = formatChangeRef(pull.ref);
    if (ticket.status !== "held") {
      this.act(`hold ${t} for your merge approval`);
      if (!this.dry) {
        // Recorded before the label moves, and saved at once: a held ticket
        // the clerk forgot would look like the owner's hold and stay put.
        this.state.heldForMerge[t.toLowerCase()] = { at: since, ...(question !== undefined ? { question } : {}) };
        await this.save();
        // Kept if this fails: a label half moved still reads as held, and a
        // ticket still in review clears the record on the next run.
        await this.deps.tracks.setStatus(ticket.ref, "held", { from: ["review"] });
      }
    } else if (question !== undefined) {
      await this.recordQuestion(t, question);
    }
    const why = this.holdReason(ticket, files);
    this.emit(mergeQuestionKey(pr, pull.headSha), {
      type: "merge-needs-approval",
      ticket: t,
      pr,
      detail:
        decisionId !== undefined && this.deps.inbox !== undefined
          ? `${pr} is ready to merge and waits for you, because ${why}: answer ${decisionId} at ${this.deps.inbox.url}`
          : `${pr} is ready to merge and waits for you, because ${why}: \`klyro ticket approve-merge ${t}\``,
    });
  }

  /** `skipped`: the loosened gate that lets this merge go ahead, which leaves a record; `excepted`: its files that `gates.sensitiveExcept` took off the sensitive list. */
  private async merge(ticket: Ticket, pull: LinkedPull, skipped: SkippedGate | undefined, excepted: number): Promise<"merged" | "refused"> {
    const t = formatTicketRef(ticket.ref);
    const pr = formatChangeRef(pull.ref);
    if (skipped !== undefined && !this.dry) {
      // Saved before the merge: a stop or a lost reply right after it must still leave the record.
      const records = (this.state.gateRecords ??= {});
      records[pr.toLowerCase()] = { at: this.now, track: formatTicketRef(this.track), ticket: t, pr, head: pull.headSha, gate: skipped, line: mergeRecordLine(skipped, this.gateSources[skipped], excepted), confirmed: false };
      try {
        await this.save();
      } catch (error) {
        delete records[pr.toLowerCase()];
        this.note(`${pr}: the record of this merge could not be saved (${errorReason(error)}); not merged this run`);
        return "refused";
      }
    }
    this.act(`squash-merge ${pr} at ${pull.headSha.slice(0, 7)}`);
    if (this.dry) {
      this.merged.set(t.toLowerCase(), pr);
      return "merged";
    }
    try {
      await this.deps.pulls.merge(pull.ref, pull.headSha);
    } catch (error) {
      this.emit(`merge-failed:${pr.toLowerCase()}:${pull.headSha}`, {
        type: "merge-failed",
        ticket: t,
        pr,
        detail: `${pr} did not merge: ${(error as Error).message}`,
      });
      delete this.state.readySince[pr.toLowerCase()];
      await this.recheckRecord(ticket, pr.toLowerCase());
      return "refused";
    }
    await this.finishMerged(ticket, { ...pull, state: "merged" });
    return "merged";
  }

  /**
   * After a merge call that failed: forgets its gate record when the PR is
   * still open. GitHub may have merged it and lost the reply, so on any other
   * answer, or none, the next run settles the record.
   */
  private async recheckRecord(ticket: Ticket, key: string): Promise<void> {
    if (this.state.gateRecords?.[key] === undefined) return;
    try {
      const pull = (await this.deps.pulls.linked(ticket.ref)).find((p) => formatChangeRef(p.ref).toLowerCase() === key);
      if (pull?.state === "open") delete this.state.gateRecords[key];
    } catch {
      // Not read: the next run settles it.
    }
  }

  /** The PR merged: make sure the ticket is closed and done, and tell the manager. */
  private async finishMerged(ticket: Ticket, pull: LinkedPull): Promise<void> {
    const t = formatTicketRef(ticket.ref);
    const pr = formatChangeRef(pull.ref);
    const record = this.state.gateRecords?.[pr.toLowerCase()];
    if (record !== undefined && !record.confirmed && !this.dry) await this.confirmRecord(record);
    await this.withdrawStaleMergeQuestions(pull, `${pr} merged`, true);
    await this.held.withdraw(pull.ref, `${pr} merged`);
    if (!ticket.closed) {
      this.act(`close ${t} (${pr} merged)`);
      if (!this.dry) await this.deps.pulls.closeIssue(ticket.ref);
    }
    this.act(`move ${t} to done`);
    if (!this.dry) {
      await this.deps.tracks.setStatus(ticket.ref, "done");
      delete this.state.heldForMerge[t.toLowerCase()];
      delete this.state.workerMissing[t.toLowerCase()];
      delete this.state.readySince[pr.toLowerCase()];
      delete this.state.blockedSince[pr.toLowerCase()];
      delete this.state.gateMissingSince[pr.toLowerCase()];
      delete this.state.gateMissingSince[`${pr.toLowerCase()}#scenario`];
      delete this.state.gateMissingSince[`${pr.toLowerCase()}#review`];
      delete this.state.dependencies[pr.toLowerCase()];
      delete this.state.pullFiles[pr.toLowerCase()];
      delete this.state.scenarios[pr.toLowerCase()];
      delete this.state.scenarioTold[pr.toLowerCase()];
    }
    this.finished.add(t);
    this.merged.set(t.toLowerCase(), pr);
    const key = await mergedEventKey(ticket, pr, () => this.deps.events.read(this.track), {
      keyTaken: (k) => this.keyTaken(k),
      queued: [...this.pending, ...this.state.outbox].map((queued) => queued.event),
    });
    if (key !== undefined) this.emit(key, { type: "merged", ticket: t, pr, detail: `${pr} merged; ${t} is done` });
  }

  private workerSeen(t: string): void {
    delete this.state.sent[workerGoneKey(t)];
    delete this.state.workerMissing[t.toLowerCase()];
  }

  /**
   * A working ticket with no PR and no live worker has lost its worker. It is
   * reported only after WORKER_GRACE_MS, so a worker started while this run
   * was reading is not taken for a lost one. One that Klyro ended because of
   * its canary is reported at once with that reason: the clerk that ended it
   * may have stopped before it told the manager.
   */
  private watchWorker(ticket: Ticket, workerLive: boolean): void {
    const t = formatTicketRef(ticket.ref);
    const key = workerGoneKey(t);
    if (workerLive) return this.workerSeen(t);
    const ended = this.sessions.find((s) => s.record.role === "worker" && s.endedReason !== undefined && sameTicket(parseTicketRef(s.record.ref), ticket.ref));
    if (ended?.endedReason !== undefined) {
      this.emit(key, { type: "worker-gone", ticket: t, session: ended.record.name, detail: endedDetail(ended.record.name, ended.endedReason) });
      return;
    }
    const since = (this.state.workerMissing[t.toLowerCase()] ??= this.now);
    if (this.now - since < WORKER_GRACE_MS) return;
    this.emit(key, {
      type: "worker-gone",
      ticket: t,
      detail: `${t} is working but has no running worker and no pull request; start one with \`klyro session start worker ${t}\` or set it back to ready; first check \`klyro session restore --dry-run\``,
    });
  }

  /** Wakes the manager once each time startable tickets drop below the track's floor. Never on a finished track: it has nothing left to brief. */
  readyFloor(startable: number, finished: boolean): void {
    const key = `ready-low:${ticketIdentity(this.track)}`;
    const floor = this.switches.readyFloor ?? DEFAULT_SWITCHES.readyFloor;
    if (finished || startable >= floor) {
      delete this.state.sent[key];
      return;
    }
    this.emit(key, {
      type: "ready-low",
      detail: `${startable} startable ticket${startable === 1 ? "" : "s"} left, below the floor of ${floor}; brief more`,
    });
  }

  /** Wakes the manager once for each urgent ticket that still needs a brief. One marked again, or set back to new, is told again. */
  urgentTickets(tickets: readonly Ticket[]): void {
    for (const ticket of tickets) {
      const key = `urgent-ticket:${ticketIdentity(ticket.ref)}`;
      if (!isUrgent(ticket) || ticket.closed || ticket.status !== "new") {
        delete this.state.sent[key];
        continue;
      }
      const t = formatTicketRef(ticket.ref);
      this.emit(key, { type: "urgent-ticket", ticket: t, detail: `${t} is urgent and has no brief yet; brief it before any other ticket` });
    }
  }
}

/**
 * What the clerk knows about a PR's scenario. `cause` keys the event, so a
 * changed scenario is told again; "unread" is a failed read, tried next run.
 */
type ScenarioCheck =
  | { readonly state: "not-needed" | "passed" | "unread" }
  | { readonly state: "missing"; readonly cause: string; readonly why: string };

function letsMerge(scenario: ScenarioCheck): boolean {
  return scenario.state === "passed" || scenario.state === "not-needed";
}

/**
 * Where a run stopped at an open PR: it merged it, waits for the owner, or left
 * it for one of the signal's reasons. `assess` returns it at every exit, so an
 * exit that does not say is a type error.
 */
type Stop = NotMergedCode | "merged" | "owner";

/** The reason of a scenario that does not let its PR merge. */
function scenarioCode(scenario: ScenarioCheck): NotMergedCode {
  return scenario.state === "missing" ? "scenario" : "unread";
}

/** Why an approved PR is not ready, the first that applies: what someone must put right comes before what GitHub still has to say. */
function notReadyCode(pull: LinkedPull, gateGaps: readonly string[], scenario: ScenarioCheck): NotMergedCode {
  if (hasConflicts(pull)) return "conflicts";
  if (gateGaps.length > 0) return "quality-gate";
  if (scenario.state === "missing") return "scenario";
  if (!isGreen(pull)) return "checks";
  return pull.mergeState === "unknown" ? "merge-state" : "blocked";
}

type WorkerCause = "worker-question" | "worker-waiting" | "worker-idle" | "worker-quiet" | "worker-stalled";

/** Which event a worker's activity calls for; a turn end matters only while the ticket is still being built. */
function causeOf(state: string, building: boolean): WorkerCause | undefined {
  switch (state) {
    case "waiting-manager":
      return "worker-question";
    case "waiting-permission":
    case "waiting-input":
      return "worker-waiting";
    case "idle":
      return building ? "worker-idle" : undefined;
    case "quiet":
      return "worker-quiet";
    // A retrying one resumes by itself, so it is no cause.
    case "stalled":
      return "worker-stalled";
    default:
      return undefined;
  }
}

/** What the manager reads when a worker it was told about is still stuck. */
function reminderText(cause: WorkerCause, name: string, ticket: string, text: string, failure?: SessionActivity["failure"]): string {
  const hint = cause === "worker-question"
    ? `${name} (${ticket}) is ${text}; answer it with \`klyro session send ${name} "<text>"\`, or post a decision if only the owner can say`
    : managerHint(cause, name, ticket, text, failure);
  return `${REMINDER}${hint}`;
}

/** What the manager reads in the event: what is wrong and the commands that look and act. */
function managerHint(cause: Exclude<WorkerCause, "worker-question">, name: string, ticket: string, text: string, failure?: SessionActivity["failure"]): string {
  const peek = `read it with \`klyro session peek ${name}\``;
  switch (cause) {
    case "worker-waiting":
      return `${name} (${ticket}) is ${text}; ${peek}, then pick an option with \`klyro session choose ${name} <n>\` or answer with \`klyro session send ${name} "<text>"\`, or post a decision if only the owner can say`;
    case "worker-idle":
      return `${name} (${ticket}) ${text} and ${ticket} has no ready PR; ${peek} and tell it what to do next with \`klyro session send ${name} "<text>"\``;
    case "worker-quiet":
      return `${name} (${ticket}) is ${text} without ending its turn, so it may hang on a command; ${peek}`;
    case "worker-stalled": {
      const retries = failure?.retries ?? 0;
      const tried = retries === 0 ? "not retried" : `after ${retries} automatic ${retries === 1 ? "retry" : "retries"}`;
      const next = failure?.ownerOnly === true
        ? "only the owner can fix it, and Klyro has told them"
        : `${peek}, then send it its next step with \`klyro session send ${name} "<text>"\``;
      return `${name} (${ticket}) is ${text} (${tried}); ${next}`;
    }
  }
}

/** The `sent` key that marks a PR head's checks done, which a worker's ci wait on that head waits for. */
export function checksDoneKey(pr: string, head: string): string {
  return `checks-done:${pr.toLowerCase()}:${head}`;
}

/** The `sent` key that holds which finish of a head's checks (its `checks-done` time) a session's ci line answered. */
export function checksToldKey(session: string, pr: string, head: string): string {
  return `checks-told:${session.toLowerCase()}:${pr.toLowerCase()}:${head}`;
}

/**
 * Whether a worker's ticket is being built: working, with no checks pending.
 * Waiting in the background for its PR's checks is how a worker should wait,
 * so that is not idle. The worker-idle cause and the nudge both decide by it.
 */
function isBuilding(info: ClerkState["tickets"][string]): boolean {
  return info.status === "working" && !info.ciPending;
}

/** `a` is a later ISO time than `b`; any valid time beats "". */
function laterThan(a: string, b: string): boolean {
  const ta = Date.parse(a);
  if (Number.isNaN(ta)) return false;
  const tb = Date.parse(b);
  return Number.isNaN(tb) || ta > tb;
}
