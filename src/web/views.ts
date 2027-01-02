import { InvalidRequest } from "../refusal.js";
import { stoppedOnLogin, workGoesOn } from "../pipeline/login-resume.js";
import { LOGIN_PROBLEM } from "../sessions/api-errors.js";
import type { SessionRecord } from "../sessions/registry.js";
import type { Clock } from "../clock.js";
import type { MisuseEntry } from "../egress/misuse.js";
import type { SectionEdits } from "../drafts/store.js";
import type { Notice } from "../identity/notices.js";
import type { DueRelease } from "../release-reminder.js";
import { GITHUB_BUDGET_CHECK } from "../github/budget.js";
import { type ASK_FIRST_GATES, type DecidableAskFirst, getConfigValue, type KlyroConfig, parseConfig, runtimeEntries } from "../config.js";
import { isClerkFindingQuestion, isTriageQuestion, needsSignature, optionLabel, type Decision } from "../decisions/model.js";
import type { DecisionStore } from "../decisions/store.js";
import { CLERK_SESSION, failedQuestionPull, isAnyClerkMergeQuestion, isClerkAcceptQuestion, isTicketMergeQuestion } from "../pipeline/clerk.js";
import { misuseRecordNeed, misuseText, NeedNames, noticeNeed, settleMisuseAction, type NeedAbout, type NeedDraft, releaseNeed, sectionEditNeed, shortRef, uniqueIds, unreadDraftNeed, unreadDraftsNeed } from "./needs.js";
import { FINDING_ACTION_FAILED, findingStuckPull } from "../pipeline/held-findings.js";
import { isOwnerMergeState, ownerMergePull } from "../pipeline/owner-merge.js";
import type { EventBus, KlyroEvent } from "../events/bus.js";
import { groupHelperRuns, type HelperRun } from "../helper-runs.js";
import type { ClerkState, Escalation, MergeHolds, StallEntry } from "../pipeline/state.js";
import { stallLine } from "../pipeline/watchdog.js";
import type { SignalStore } from "../pipeline/signals.js";
import type { RunnerWait } from "../pipeline/waits.js";
import { summaryOf } from "./summary.js";
import type { ShippedGitHub } from "../github/shipped-details.js";
import type { SessionRole } from "../runtimes/choices.js";
import { configRuntimeOf, missingHelperCapabilities, runtimeChoices, sessionRoleRuntime, sessionRuntimeIds } from "../runtimes/catalog.js";
import { shown } from "../shown.js";
import { cutAtWord, withoutPaths } from "../text.js";
import { activityJson } from "../sessions/activity.js";
import type { SessionService, SessionView } from "../sessions/service.js";
import { liveWorkers, workerSlots } from "../sessions/slots.js";
import type { SettingsService } from "../settings.js";
import type { TriageStandingsRead } from "../triage-standing.js";
import { TRIAGE_STUCK } from "../triage-trouble.js";
import type { HoldNote } from "../pipeline/holds.js";
import { isMainFailureState } from "../pipeline/main-failure.js";
import type { ReadCache } from "../tracker/tracker.js";
import { isUrgent } from "../tracker/marks.js";
import { whyNotStartable, type Ticket } from "../tickets/model.js";
import { changeUrl, formatChangeRef, formatTicketRef, parseChangeRef, parseTicketRef, sameChange, sameTicket, ticketHostRunUrl, ticketIdentity, ticketUrl, type ChangeRef, type TicketRef } from "../refs.js";
import { DEFAULT_SWITCHES, looserGates, type TrackEntry, type TrackRegistry } from "../tracks/registry.js";
import { namedTracks } from "../tracks/names.js";
import { keptTicketTitles, type TrackService, type TrackView } from "../tracks/service.js";
import {
  type ActivityJson,
  activityText,
  CLERK_TICK_MINUTES,
  type DecisionSetting,
  duration,
  type HealthItem,
  type HelperCount,
  type LaunchedWith,
  type NeedItem,
  type NowView,
  type RelatedLink,
  type SessionRow,
  type SettingsView,
  sentValue,
  type ShippedDetails,
  type ShippedItem,
  type ShippedView,
  TICKET_STATUSES,
  type TicketCard,
  type TicketStatusName,
  type TrackBoard,
  type TrackNamesView,
  type TriagePull,
  type SummaryView,
  type WaitingView,
  WEB_CONFIG_KEYS,
  type WebConfigKey,
  type WorkerCount,
  MANAGER_GATES,
} from "./shared.js";
import type { OwnerAction } from "./shared-actions.js";
import type { HealthCheck } from "./shared-admin.js";

/** A track read from GitHub is reused this long, so a page left open does not use up the GraphQL limit. */
export const TRACK_TTL_MS = 60_000;
/** Setup checks start processes and call GitHub; they change rarely. */
export const HEALTH_TTL_MS = 5 * 60_000;
/** The count is read often, so it takes a track or the setup checks from a kept copy this old. */
export const COUNT_TTL_MS = 10 * 60_000;
/** The count reads a track, or runs the setup checks, again this long after that failed. */
export const COUNT_RETRY_MS = 60_000;
const SHIPPED_DAYS = 7;
const DAY_MS = 24 * 60 * 60_000;

/** What the clerk raised, and whether only the track's manager can clear it. */
export type RaisedItem = Escalation & { readonly key?: string; readonly forManager?: boolean };

export interface WebViewDeps {
  readonly registry: Pick<TrackRegistry, "list">;
  /** The kept track reads, whose titles name the tracks the owner did not; absent, no title is known. */
  readonly cache?: Pick<ReadCache, "peek">;
  /** Signs in to GitHub on first use; a failure shows on the page, not at start. */
  readonly tracks: () => Promise<Pick<TrackService, "read">>;
  readonly sessions: () => Promise<Pick<SessionService, "list">>;
  /** What a session started with, its model and effort read by the runtime `config` names; it never fails. */
  readonly launchedWith?: (session: string, config: KlyroConfig | undefined) => Promise<LaunchedWith | undefined>;
  /** The runs of `klyro helper` of the last `days` days (helper-runs.jsonl). */
  readonly helperRuns?: (days: number) => Promise<readonly HelperRun[]>;
  readonly store: Pick<DecisionStore, "list">;
  /** Whether a decision's asker may act on its answer: the inbox's own check, its signature included. */
  readonly settled: (decision: Decision) => Promise<boolean>;
  readonly events: Pick<EventBus, "read" | "cursor">;
  /** The setup checks with their fixes; the Now view shows them without the fixes, the Health view with them. */
  readonly doctor: () => Promise<readonly HealthCheck[]>;
  readonly config: () => Promise<KlyroConfig>;
  readonly settings: Pick<SettingsService, "recent">;
  readonly clock: Clock;
  /** What the clerk raised (clerk.json); a stuck worker or PR only its manager can help is `forManager`. */
  readonly escalations?: () => Promise<readonly RaisedItem[]>;
  /** Each ticket as the clerk last read it (clerk.json), by lowercase ref. */
  readonly tickets?: () => Promise<ClerkState["tickets"]>;
  /** Sessions the stall watchdog marked as a health issue (clerk.json watchdog entries with `health`). */
  readonly stalls?: () => Promise<readonly StallEntry[]>;
  /** Ready tickets the runner holds behind a stalled worker's ticket (runner-waits.json), only those whose stall still stands in clerk.json. */
  readonly waits?: () => Promise<readonly RunnerWait[]>;
  /** Tickets the clerk holds for the owner's merge approval (clerk.json heldForMerge), lowercased ref to the PR and the merge question it recorded, if any. */
  readonly mergeHolds?: () => Promise<MergeHolds>;
  /** What managers said of their holds (holds.json), by lowercased ticket ref. */
  readonly holdNotes?: () => Promise<ReadonlyMap<string, HoldNote>>;
  /** Each ticket's open PR as clerk.json last recorded it: lowercased ticket ref to PR ref. */
  readonly openPulls?: () => Promise<ReadonlyMap<string, string>>;
  /** Each ticket's failed CI run on its PR's current head (ci-runs.json matched against clerk.json): lowercased ticket ref to its GitHub Actions run URL. */
  readonly ciRuns?: () => Promise<ReadonlyMap<string, string>>;
  /** The new devices and OAuth clients the owner has not confirmed; none while sign-in is off. */
  readonly notices?: () => Promise<readonly Notice[]>;
  /** The misused secrets of each session (misuse.json); it throws when the record cannot be read. */
  readonly misuses?: () => Promise<readonly MisuseEntry[]>;
  /** The edits of approved sections with the owner's login that they have not settled; it throws when the folder of the drafts cannot be read. */
  readonly sectionEdits?: () => Promise<SectionEdits>;
  /** What the release reminder shows, while a release is due and it is not put off; undefined too when the config cannot be read, which has a check of its own. */
  readonly dueRelease?: () => Promise<DueRelease | undefined>;
  /** The pull requests on the triage's record (triage-changes.json), oldest first. */
  readonly triagePulls?: () => Promise<readonly ChangeRef[]>;
  /** What the clerk last saw of each of them (triage-standing.json). */
  readonly triageStandings?: () => Promise<TriageStandingsRead>;
  /** What slows work down (signals.json); absent, nothing is known to. */
  readonly signals?: Pick<SignalStore, "read">;
  /** What GitHub knows about a merged PR and its ticket, read or kept, when the owner opens a shipped item. */
  readonly shippedDetail?: (pr: ChangeRef, ticket: TicketRef | undefined) => Promise<ShippedGitHub>;
}

/** How a view reads: `refresh` passes every kept copy, `count` makes do with older ones. */
interface ReadMode {
  readonly refresh?: boolean;
  readonly count?: boolean;
}

/** A manager's check, and when what it warns about began, where that is the manager's activity. */
interface ManagerCheck {
  readonly check: HealthItem;
  readonly since?: string;
}

interface Kept<T> {
  readonly at: number;
  readonly value: T;
}

/** The answer's fields that come from GitHub, named one by one so the reader's result can change without changing the API. */
function githubFields({ change, review, checks, size, next, limited }: ShippedGitHub): Pick<ShippedDetails, "change" | "review" | "checks" | "size" | "next" | "limited"> {
  return {
    ...(change !== undefined ? { change } : {}),
    ...(review !== undefined ? { review } : {}),
    ...(checks !== undefined ? { checks } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(next !== undefined ? { next } : {}),
    ...(limited !== undefined ? { limited } : {}),
  };
}

/** Builds what the Now, Shipped and Settings views show. */
export class WebViews {
  private readonly boards = new Map<string, Kept<TrackBoard>>();
  /** The newest read of each track that has not ended; one a refresh or `dropBoard` overtook is not in it, and its result is not kept. */
  private readonly reading = new Map<string, Promise<TrackBoard>>();
  private health: Kept<readonly HealthCheck[]> | undefined;
  /** The last run of the setup checks when it failed; only the count uses it. */
  private failedChecks: Kept<readonly HealthCheck[]> | undefined;
  /** The newest run of the setup checks that has not ended. */
  private running: Promise<ChecksRun> | undefined;

  constructor(private readonly deps: WebViewDeps) {}

  async now(options: { refresh?: boolean } = {}): Promise<NowView> {
    return this.read({ refresh: options.refresh === true });
  }

  /**
   * How many things wait for the owner: the items `now()` makes that name no
   * decision, made by the same code. The navigation asks often, so tracks and
   * setup checks come from copies up to COUNT_TTL_MS old.
   */
  async waiting(): Promise<WaitingView> {
    const { at, needsYou } = await this.read({ count: true });
    return { at, waiting: needsYou.filter((n) => n.decision === undefined).length };
  }

  /** How work is going, from the same copies as `now()`; code alone makes it. */
  async summary(): Promise<SummaryView> {
    const view = await this.now();
    // After the boards, so a track read just now gives its name too.
    const [{ names }, signals] = await Promise.all([this.trackNames(), this.deps.signals?.read() ?? { signals: [], unread: false }]);
    return summaryOf(view, names, signals);
  }

  private async read(mode: ReadMode): Promise<NowView> {
    const entries = await this.deps.registry.list();
    const [boards, sessions, health, decisions, holdsRead, notesRead, { pulls, held: heldPulls }, runs, jobs] = await Promise.all([
      Promise.all(entries.map((entry) => this.board(entry, mode))),
      this.listSessions(),
      this.readChecks(mode).then((checks) => checks.map(({ name, status, detail }): HealthItem => ({ name, status, detail }))),
      this.deps.store.list(),
      this.mergeHolds(),
      this.holdNotes(),
      this.relatedPulls(entries),
      this.ciRunLinks(),
      this.jobMinutes(),
    ]);
    const holds = holdsRead.map;
    // Read after the boards, so a track read just now gives its name too.
    const names = new NeedNames(await namedTracks({ list: async () => entries }, this.deps.cache ?? { peek: async () => undefined }), boards);
    // The answers whose asker may act on them. One that needs no signature under any switch is settled as it is, so this
    // reads no key for it. A check that fails settles nothing: that decision still waits.
    const unacted = decisions.filter((d) => d.status === "answered" && d.acted === undefined);
    const checked = await Promise.all(unacted.map(async (d) => !needsSignature(d, true) || this.deps.settled(d).catch(() => false)));
    const answered = new Set(unacted.filter((_, i) => checked[i] === true).map((d) => d.posted.id));
    // Those that wait for the owner, as the Decisions page groups them: an answer without the signature it needs leaves one open.
    const waitingDecisions = decisions.filter((d) => d.status !== "withdrawn" && d.acted === undefined && !answered.has(d.posted.id));
    // Each manager check with the track it is about, so its Needs-you item links to that track.
    const managerChecks = await Promise.all(
      entries.map(async (entry) => ({
        entry,
        ...await this.managerCheck(entry, sessions.rows).catch(
          (error: unknown): ManagerCheck => ({ check: { name: `manager ${formatTicketRef(entry.ref)}`, status: "warn", detail: `its events could not be read: ${(error as Error).message}` } }),
        ),
      })),
    );
    const managers = managerChecks.map(({ check }) => check);
    const allHealth = [...health, ...managers];
    // Each held ticket that waits for the owner's merge approval, with its link and the merge question it opens, by lowercase ref; worked out once for the item and the card.
    const waits = new Map<string, MergeWait>();
    for (const board of boards) {
      for (const t of board.columns.held) {
        // The owner answered; the clerk has yet to act on it.
        const question = holds.get(t.ref.toLowerCase())?.question;
        if (question !== undefined && answered.has(question)) continue;
        const wait = mergeWait(t, holds, decisions, board.requireSignature);
        if (wait !== undefined) waits.set(t.ref.toLowerCase(), wait);
      }
    }
    const now = this.deps.clock.now();
    const tracks = boards.map((board) => withRelated(withHeldReasons(withActivity(board, sessions.rows), waits, notesRead.map, decisions), sessions.rows, pulls, heldPulls, runs));

    const needsYou: NeedDraft[] = [];
    for (const d of waitingDecisions) {
      needsYou.push({ kind: "decision", text: `Decision: ${d.posted.question}`, link: "/inbox", ...names.decision(d), related: [...(isTriageQuestion(d) ? decisionRelated(d.posted) : ticketNeedRelated(d.posted.track, d.posted.ticket, sessions.rows, pulls, runs, d.posted.pr)), decisionLink(d.posted.id)] });
    }
    for (const notice of await (this.deps.notices?.() ?? Promise.resolve([]))) needsYou.push(noticeNeed(notice));
    for (const item of await this.misuseItems(entries, sessions.rows, pulls, names)) needsYou.push(item);
    for (const item of await this.sectionEditItems()) needsYou.push(item);
    // Ready tickets the runner holds behind a stalled worker are not items of their own: the
    // manager has an `overlap` event for each, and the stall clears or escalates by itself.
    // The stalled session's own item names them. None when the waits cannot be read.
    const runnerWaits = await (this.deps.waits?.() ?? Promise.resolve([])).catch((): readonly RunnerWait[] => []);
    // One sign-in clears every session that stopped on a login problem, so they share one item.
    // Only those the clerk will tell to carry on: a paused track's or a closed ticket's session is told nothing.
    const tickets = await (this.deps.tickets?.() ?? Promise.resolve({})).catch(() => ({}));
    const activeTracks = new Set(entries.filter((e) => !e.switches.paused).map((e) => formatTicketRef(e.ref).toLowerCase()));
    const resumable = new Set(sessions.signedOut.filter((record) => workGoesOn(record, tickets, activeTracks)).map((record) => record.name));
    const onLoginItem = (row: SessionRow): boolean => resumable.has(row.name);
    const signedOut = sessions.rows.filter(onLoginItem);
    if (signedOut.length > 0) needsYou.push({ ...loginItem(signedOut), ...names.signIn(signedOut) });
    // Only a manager can help most stuck workers: they are no item here. A stuck manager's own item counts them.
    const stuckManagers = new Set(
      entries.filter((e) => !e.switches.paused && managerStuck(managerOf(e, sessions.rows))).map((e) => formatTicketRef(e.ref).toLowerCase()),
    );
    const raised = await (this.deps.escalations?.() ?? Promise.resolve([])).catch((): readonly RaisedItem[] => []);
    const covered = (e: RaisedItem, row: SessionRow): boolean => onLoginItem(row) || e.forManager === true;
    const held = raised.filter((e) => {
      const row = stillStuckRow(e, sessions.rows);
      return e.forManager === true && row !== undefined && !onLoginItem(row) && stuckManagers.has(e.track.toLowerCase());
    });
    for (const item of this.raisedItems(raised, sessions.rows, pulls, runs, names, runnerWaits, covered)) needsYou.push(item);
    // One short line per stalled session, with no screen text; it replaces the `stalls` check's item.
    // When the stalled sessions cannot be read, the check's own item stays, so the warning is not lost.
    const stalls = await (this.deps.stalls?.() ?? Promise.resolve([])).then(
      (list): readonly StallEntry[] | undefined => list,
      () => undefined,
    );
    for (const e of stalls ?? []) {
      const row = sessions.rows.find((r) => r.name === e.session);
      // A worker with no known cause is its manager's to look at; the Health page's stalls check names it.
      if (row === undefined || row.role === "worker") continue;
      needsYou.push({ kind: "session", text: `${stallLine(e, now)}${waitingOn(runnerWaits, e.session ?? "")}`, ...names.stalled(row, e.since, e.track), actions: sessionActions(row, ["peek", "open-terminal"]), related: sessionNeedRelated(row, sessions.rows, pulls) });
    }
    for (const s of sessions.rows) {
      // The triage waiting, quiet or stalled; a manager's shows through its health check below.
      if (s.role !== "triage" || s.activity === undefined || !OWNER_NOW.has(s.activity.state) || onLoginItem(s)) continue;
      const doing = shortActivityText(s.activity, now);
      needsYou.push({ kind: "session", text: `${s.name} is ${doing}${doing.endsWith("…") ? "" : "."} ${s.activity.state === "stalled" ? STALLED_TEXT : "Answer it."}`, ...names.stalled(s, s.activity.since), actions: sessionActions(s, ["open-terminal", "peek", "send"]), related: sessionNeedRelated(s, sessions.rows, pulls) });
    }
    if (holdsRead.error !== undefined) {
      needsYou.push({ kind: "health", text: `The clerk's record (clerk.json) could not be read: ${holdsRead.error}. Held tickets that wait for your merge approval do not show here until it can.`, ...names.clerkRecord(), related: [] });
    }
    if (notesRead.error !== undefined) {
      needsYou.push({ kind: "health", text: `The record of holds (holds.json) could not be read: ${withoutPaths(notesRead.error)}. The Board does not show the reasons and times managers gave until it can.`, ...names.holdNotes(), related: [] });
    }
    for (const board of tracks) {
      if (board.error !== undefined) needsYou.push({ kind: "health", text: `${board.ref} could not be read: ${board.error}`, link: board.url, ...names.unreadTrack(board.ref), related: [link("track", board.ref, board.url)] });
      for (const t of board.columns.held) {
        const wait = waits.get(t.ref.toLowerCase());
        if (wait === undefined) continue;
        needsYou.push({
          kind: "held",
          text: `${t.ref} waits for your merge approval: ${t.title}`,
          link: wait.link,
          ...names.held(t.ref, board.ref),
          // A settled question gave no wait above, so this one still waits for the owner.
          ...(wait.decision !== undefined ? { decision: wait.decision } : {}),
          // Without the passkey switch an unsigned go-ahead counts; with it, only the signed answer on Decisions does.
          ...(board.requireSignature ? {} : { actions: [{ id: "approve-merge", label: "Approve merge", issue: t.ref }] }),
          related: [...(t.related ?? []), ...(wait.decision !== undefined ? [decisionLink(wait.decision)] : [])],
        });
      }
      for (const status of TICKET_STATUSES) {
        for (const t of board.columns[status]) {
          if (t.problem !== undefined) needsYou.push({ kind: "ticket", text: `${t.ref}: ${t.problem}`, link: t.url, ...names.brokenTicket(t.ref, board.ref), actions: [{ id: "set-status", label: "Set status", issue: t.ref, status }], related: t.related ?? [] });
        }
      }
    }
    for (const s of sessions.rows) {
      if (s.state === "needs-trust") {
        // The owner answered about this very run of the session; the clerk has yet to act on it. Once it has, a session still at its prompt has its item again.
        if (decisions.some((d) => answered.has(d.posted.id) && d.posted.trust?.session === s.name && d.posted.trust.startedAt === s.startedAt)) continue;
        // Also the terminal's way in, should the page's terminal not be at hand.
        // Only when the clerk's question for this session waits in the Inbox.
        const asked = decisions.some((d) => d.status === "open" && d.posted.trust?.session === s.name) ? "; Klyro's clerk asks in the Inbox whether to trust it" : "";
        // Named only when it is about this very run of the session, so a question about an earlier one never hides the item.
        const question = waitingDecisions.find((d) => d.posted.trust?.session === s.name && d.posted.trust.startedAt === s.startedAt);
        needsYou.push({ kind: "session", text: `${s.name} waits for you to trust its folder${asked}`, command: s.attach, ...names.trust(s), ...(question !== undefined ? { decision: question.posted.id } : {}), actions: sessionActions(s, ["open-terminal"]), related: sessionNeedRelated(s, sessions.rows, pulls) });
      }
    }
    // A setup check is fixed on the Health page; a manager's check names its own command.
    // A failed setup check needs the owner here, and so does a GitHub budget that is
    // not ok (running low, or its record unreadable); other warnings stay on the Health page.
    for (const h of health) {
      if (h.name === "stalls") {
        // Each stalled session has its own item above; the check stands in only when they could not be read.
        if (stalls === undefined && h.status !== "ok") needsYou.push({ kind: "health", text: `${h.name}: ${h.detail}`, link: "/system?tab=health", ...names.check(h.name), related: [] });
        continue;
      }
      if (h.status === "fail" || (h.name === GITHUB_BUDGET_CHECK && h.status !== "ok")) needsYou.push({ kind: "health", text: `${h.name}: ${h.detail}`, link: "/system?tab=health", ...names.check(h.name), related: [] });
    }
    for (const { entry, check: h, since } of managerChecks) {
      if (h.status === "ok") continue;
      const manager = managerOf(entry, sessions.rows);
      // The login item or its folder-trust item above already says it.
      if (manager !== undefined && (onLoginItem(manager) || manager.state === "needs-trust")) continue;
      const stuck = held.filter((e) => e.track.toLowerCase() === formatTicketRef(entry.ref).toLowerCase()).length;
      const waiting = stuck === 0 ? "" : `; ${stuck} stuck worker${stuck === 1 ? " waits" : "s wait"} on it`;
      needsYou.push({ kind: "health", text: `${h.name}: ${h.detail}${waiting}`, ...names.manager(entry.ref, since), ...(h.actions !== undefined ? { actions: h.actions } : {}), related: managerNeedRelated(entry, sessions.rows) });
    }

    const release = await this.deps.dueRelease?.();
    if (release !== undefined) needsYou.push(releaseNeed(release));

    // The count shows none of it.
    const triage = mode.count === true ? undefined : await this.triage(waitingDecisions, raised);
    return {
      at: new Date(now).toISOString(),
      needsYou: uniqueIds(needsYou),
      tracks,
      sessions: withSessionRelated(sessions.rows, pulls),
      ...(sessions.error !== undefined ? { sessionsError: sessions.error } : {}),
      health: allHealth,
      ...(jobs !== undefined ? { jobs } : {}),
      ...(triage !== undefined ? { triage } : {}),
    };
  }

  /** An item per session with misused secrets, also after it ended; one alone when the record cannot be read. */
  private async misuseItems(tracks: readonly TrackEntry[], rows: readonly SessionRow[], pulls: ReadonlyMap<string, string>, names: NeedNames): Promise<NeedDraft[]> {
    let misuses: readonly MisuseEntry[];
    try {
      misuses = (await this.deps.misuses?.()) ?? [];
    } catch {
      return [misuseRecordNeed()];
    }
    const now = this.deps.clock.now();
    return misuses.map((entry) => {
      const row = rows.find((r) => r.name === entry.session);
      const track = tracks.find(({ ref }) => ticketIdentity(ref) === entry.track);
      return {
        kind: "session",
        text: misuseText(entry, now),
        command: "klyro secret misuse",
        ...names.misuse(entry, track === undefined ? undefined : formatTicketRef(track.ref), row),
        actions: [...(row === undefined ? [] : sessionActions(row, ["peek", "open-terminal"])), settleMisuseAction(entry)],
        related: row === undefined ? [] : sessionNeedRelated(row, rows, pulls),
      };
    });
  }

  /** An item per recorded edit of an approved section, whatever became of its ticket or track, and one per draft that cannot be read. */
  private async sectionEditItems(): Promise<NeedDraft[]> {
    let read: SectionEdits | undefined;
    try {
      read = await this.deps.sectionEdits?.();
    } catch {
      return [unreadDraftsNeed()];
    }
    const { edits, problems } = read ?? { edits: [], problems: [] };
    const items: NeedDraft[] = [];
    const unread = new Set(problems.map(({ draft }) => draft));
    for (const edit of edits) {
      try {
        items.push(sectionEditNeed(edit));
      } catch {
        // A key that is no ticket's hides this edit alone, and its draft's item says so.
        unread.add(edit.draft);
      }
    }
    return [...items, ...[...unread].map(unreadDraftNeed)];
  }

  /** The triage's pull requests; undefined when there is none. No failed read fails the view. */
  private async triage(waiting: readonly Decision[], raised: readonly RaisedItem[]): Promise<NowView["triage"]> {
    let recorded: readonly ChangeRef[];
    try {
      recorded = await (this.deps.triagePulls?.() ?? Promise.resolve([]));
    } catch {
      return { pulls: [], error: "Klyro could not read which pull requests the triage opened." };
    }
    if (recorded.length === 0) return undefined;
    const { entries, broken } = (await this.deps.triageStandings?.()) ?? { entries: [], broken: false };
    const asking = [
      ...waiting.filter((d) => isTriageQuestion(d) && isAnyClerkMergeQuestion(d)).map((d) => d.posted.pr ?? d.posted.track),
      ...raised.filter((e) => e.session === CLERK_SESSION && e.state === TRIAGE_STUCK).map((e) => e.track),
    ].flatMap((pr) => changeOf(pr) ?? []);
    const pulls = recorded.map((change): TriagePull => {
      const seen = entries.find((entry) => sameChange(parseChangeRef(entry.change), change));
      return {
        ref: formatChangeRef(change),
        url: changeUrl(change),
        ...(seen?.title !== undefined ? { title: seen.title } : {}),
        ...(seen?.standing !== undefined ? { standing: seen.standing } : {}),
        ...(asking.some((pr) => sameChange(pr, change)) ? { needsYou: true } : {}),
      };
    });
    return {
      pulls: pulls.sort((a, b) => Number(b.needsYou === true) - Number(a.needsYou === true)),
      ...(broken ? { standingError: "Klyro could not read where these pull requests stand." } : {}),
    };
  }

  /** How often the runner and the clerk run; undefined when the config cannot be read, which must fail neither the board nor the count. */
  private async jobMinutes(): Promise<NowView["jobs"]> {
    try {
      const { runner } = await this.deps.config();
      return { runnerMinutes: runner.intervalMinutes, clerkMinutes: CLERK_TICK_MINUTES };
    } catch {
      return undefined;
    }
  }

  /** Each registered track's name, the one `klyro track list` prints. It calls no GitHub. */
  async trackNames(): Promise<TrackNamesView> {
    const tracks = await namedTracks(this.deps.registry, this.deps.cache ?? { peek: async () => undefined });
    return { names: tracks.map(({ entry, name, set }) => ({ ref: formatTicketRef(entry.ref), name, set })) };
  }

  /** Tickets the clerk merged, and those closed as already fixed, in the last seven days, newest day first, in the owner's time zone. */
  async shipped(): Promise<ShippedView> {
    const { timeZone } = await this.deps.config();
    const since = this.deps.clock.now() - SHIPPED_DAYS * 24 * 60 * 60_000;
    const titles = new Map<string, string>();
    for (const kept of this.boards.values()) {
      for (const status of TICKET_STATUSES) for (const t of kept.value.columns[status]) titles.set(t.ref.toLowerCase(), t.title);
    }
    const items: ShippedItem[] = [];
    const unread: string[] = [];
    for (const entry of await this.deps.registry.list()) {
      // One unreadable log leaves out that track only.
      const events = await this.deps.events.read(entry.ref).catch(() => {
        unread.push(formatTicketRef(entry.ref));
        return [];
      });
      for (const event of events) {
        if ((event.type !== "merged" && event.type !== "ticket-closed") || Date.parse(event.at) < since) continue;
        const title = event.ticket !== undefined ? titles.get(event.ticket.toLowerCase()) : undefined;
        items.push({
          track: formatTicketRef(entry.ref),
          at: event.at,
          detail: event.detail,
          ...(event.type === "ticket-closed" ? { closed: true as const } : {}),
          ...(event.ticket !== undefined ? { ticket: event.ticket } : {}),
          ...(event.pr !== undefined ? { pr: event.pr } : {}),
          ...(title !== undefined ? { title } : {}),
          related: mergeRelated(entry.ref, event),
        });
      }
    }
    items.sort((a, b) => b.at.localeCompare(a.at));
    const day = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    const days: Array<{ date: string; items: ShippedItem[] }> = [];
    for (const item of items) {
      const date = day.format(new Date(item.at));
      const last = days.at(-1);
      if (last?.date === date) last.items.push(item);
      else days.push({ date, items: [item] });
    }
    return { days, timeZone, total: items.filter((i) => i.closed !== true).length, ...(unread.length > 0 ? { unread } : {}) };
  }

  /**
   * The details of one merge. The event logs of the registered tracks decide
   * which PRs it answers for, before anything is read from GitHub, so a
   * request cannot make the owner's token read any other PR. Undefined for a
   * PR none of them merged.
   */
  async shippedDetails(prText: string | null): Promise<ShippedDetails | undefined> {
    const asked = changeOf(prText ?? undefined);
    if (asked === undefined) throw new InvalidRequest("pr must name a pull request as owner/repo#number");
    const found = await this.mergeOf(asked);
    if (found === undefined) return undefined;
    const { track, event, pr, log } = found;
    const ticket = ticketOf(event.ticket);
    const claimed = ticket === undefined ? undefined : firstClaim(log, ticket, event);
    const [approvedAt, github] = await Promise.all([
      this.mergeApproval(pr),
      // A failed read loses GitHub's fields only, and its error may name a path, so none of it is answered.
      (this.deps.shippedDetail?.(pr, ticket) ?? Promise.resolve({})).catch((): ShippedGitHub => ({})),
    ]);
    return {
      pr: formatChangeRef(pr),
      track: formatTicketRef(track),
      mergedAt: event.at,
      ...(ticket !== undefined ? { ticket: formatTicketRef(ticket) } : {}),
      ...(claimed !== undefined ? { builtMs: Date.parse(event.at) - claimed } : {}),
      ...(approvedAt !== undefined ? { owner: { approvedAt } } : {}),
      related: mergeRelated(track, event),
      ...githubFields(github),
    };
  }

  /** The newest `merged` event about `asked` over the registered tracks, with its track's log. An unreadable log is skipped. */
  private async mergeOf(asked: ChangeRef): Promise<{ track: TicketRef; event: KlyroEvent; pr: ChangeRef; log: readonly KlyroEvent[] } | undefined> {
    let newest: { track: TicketRef; event: KlyroEvent; pr: ChangeRef; log: readonly KlyroEvent[] } | undefined;
    for (const { ref: track } of await this.deps.registry.list()) {
      const log = await this.deps.events.read(track).catch((): KlyroEvent[] => []);
      for (const event of log) {
        if (event.type !== "merged") continue;
        const pr = changeOf(event.pr);
        if (pr === undefined || !sameChange(pr, asked)) continue;
        if (newest === undefined || Date.parse(event.at) >= Date.parse(newest.event.at)) newest = { track, event, pr, log };
      }
    }
    return newest;
  }

  /**
   * When the owner answered `merge` to the clerk's newest question about this
   * PR that the clerk acted on; it acts only after it checked the answer and
   * its signature. A question about a PR of the triage is no ticket's approval.
   * Undefined says nothing about who merged the PR.
   */
  private async mergeApproval(pr: ChangeRef): Promise<string | undefined> {
    const decisions = await this.deps.store.list().catch((): Decision[] => []);
    const approved = decisions.filter((d) => {
      const about = changeOf(d.posted.pr);
      return isTicketMergeQuestion(d) && d.acted?.chosen === "merge" && about !== undefined && sameChange(about, pr);
    });
    return approved.reduce<Decision | undefined>((a, b) => (a === undefined || b.postedAt >= a.postedAt ? b : a), undefined)?.answer?.at;
  }

  async settings(): Promise<SettingsView> {
    const [config, entries, log] = await Promise.all([this.deps.config(), this.deps.registry.list(), this.deps.settings.recent()]);
    // Each role carries its configured runtime (null: the fallback) and, in its choices, the effective one; `runtimes` holds the ids the Roles page offers the blind pick and, of those, the session roles and the read-only helpers, the default and the blind pick's.
    const runtimeOf = configRuntimeOf(config);
    const choices = (role: SessionRole) => runtimeChoices(sessionRoleRuntime(config, role), runtimeOf);
    const manager = { ...config.sessions.manager, choices: choices("manager") };
    const worker = { ...config.sessions.worker, choices: choices("worker") };
    const triage = { ...config.sessions.triage, choices: choices("triage") };
    const author = { ...config.sessions["track-author"], choices: choices("track-author") };
    const ids = Object.keys(runtimeEntries(config));
    const runtimes = {
      ids,
      ...sessionRuntimeIds(ids, runtimeOf),
      helperIds: ids.filter((id) => missingHelperCapabilities(runtimeOf(id).capabilities).length === 0),
      default: config.defaultRuntime,
      blindPick: config.inbox.blindPickRuntime,
    };
    return {
      settings: {
        maxWorkingSessions: config.maxWorkingSessions,
        timeZone: config.timeZone,
        awayHours: config.awayHours,
        manager,
        worker,
        triage,
        "track-author": author,
        runtimes,
      },
      tracks: entries.map((entry) => ({ ref: formatTicketRef(entry.ref), switches: entry.switches, looser: looserGates(entry) })),
      log,
      defaults: { config: configDefaults(), switches: DEFAULT_SWITCHES },
    };
  }

  /**
   * A track's board, from its kept copy while that is young enough. Reads that
   * come while one is in flight share it; a refresh starts its own.
   */
  private async board(entry: TrackEntry, mode: ReadMode): Promise<TrackBoard> {
    const key = formatTicketRef(entry.ref).toLowerCase();
    const kept = this.boards.get(key);
    const now = this.deps.clock.now();
    // A copy that is not fresh is one whose last read failed.
    const ttl = mode.count !== true ? TRACK_TTL_MS : kept?.value.fresh === true ? COUNT_TTL_MS : COUNT_RETRY_MS;
    const switches = { paused: entry.switches.paused, requireSignature: entry.switches.requireSignature };
    if (mode.refresh !== true && kept !== undefined && now - kept.at < ttl) return { ...kept.value, ...switches };
    const inFlight = mode.refresh === true ? undefined : this.reading.get(key);
    if (inFlight !== undefined) return { ...(await inFlight), ...switches };
    const read = this.readBoard(entry, key);
    this.reading.set(key, read);
    try {
      const board = await read;
      if (this.reading.get(key) === read) this.boards.set(key, { at: now, value: board });
      return board;
    } finally {
      if (this.reading.get(key) === read) this.reading.delete(key);
    }
  }

  /** Reads a track from its tracker; a failed read gives the last good copy, or an empty board, with the error. */
  private async readBoard(entry: TrackEntry, key: string): Promise<TrackBoard> {
    try {
      return toBoard(entry, await (await this.deps.tracks()).read(entry.ref));
    } catch (error) {
      // Keep showing the last good copy, with the error.
      const kept = this.boards.get(key);
      return kept !== undefined ? { ...kept.value, fresh: false, error: (error as Error).message } : emptyBoard(entry, (error as Error).message);
    }
  }

  /**
   * Expires a track's kept board, so the next view or count reads it again: a
   * write just changed one of its tickets. A read in flight may have missed
   * that write, so it is let go of. The copy stays, for when the next read fails.
   */
  dropBoard(track: TicketRef): void {
    const key = formatTicketRef(track).toLowerCase();
    this.reading.delete(key);
    const kept = this.boards.get(key);
    if (kept !== undefined) this.boards.set(key, { ...kept, at: Number.NEGATIVE_INFINITY });
  }

  /** What `GET /sessions` answers. The titles come from the last reads of the tracks, so it calls no GitHub. */
  async sessionRows(): Promise<{ rows: SessionRow[]; workers?: WorkerCount; error?: string }> {
    const [listed, config, pulls] = await Promise.all([
      this.listSessions(),
      this.deps.config().catch(() => undefined),
      this.deps.registry
        .list()
        .then(async (entries) => (await this.relatedPulls(entries)).pulls)
        .catch(() => new Map<string, string>()),
    ]);
    const rows = await this.withLaunches(await this.withTitles(withSessionRelated(listed.rows, pulls)), config);
    if (listed.error !== undefined) return { rows, error: listed.error };
    if (config === undefined) return { rows };
    const limit = config.maxWorkingSessions;
    const { taken, asleep } = workerSlots(liveWorkers(listed.views), limit, this.deps.clock.now());
    return { rows, workers: { taken, limit, asleep } };
  }

  /** The rows, each worker's with its ticket's title where a kept read of its track has one. */
  private async withTitles(rows: readonly SessionRow[]): Promise<SessionRow[]> {
    // One read of a track for all its workers.
    const cached = new Map<string, Promise<ReadonlyMap<string, string>>>();
    return Promise.all(
      rows.map(async (row) => {
        if (row.role !== "worker" || row.track === undefined) return row;
        const track = refKey(row.track);
        const ticket = refKey(row.ref);
        if (track === undefined || ticket === undefined) return row;
        let title = titleText(this.boardTitle(track, ticket));
        if (title === undefined && this.deps.cache !== undefined) {
          const titles = cached.get(track) ?? keptTicketTitles(this.deps.cache, parseTicketRef(row.track));
          cached.set(track, titles);
          title = titleText((await titles).get(ticket));
        }
        return title === undefined ? row : { ...row, title };
      }),
    );
  }

  /** The rows, each with what its session started with and the helpers it ran, where Klyro knows them. */
  private async withLaunches(rows: readonly SessionRow[], config: KlyroConfig | undefined): Promise<SessionRow[]> {
    const helpers = await this.helperCounts(rows);
    return Promise.all(
      rows.map(async (row) => {
        const launchedWith = await this.deps.launchedWith?.(row.name, config);
        const own = helpers.get(row.name);
        return { ...row, ...(launchedWith !== undefined ? { launchedWith } : {}), ...(own !== undefined ? { helpers: own } : {}) };
      }),
    );
  }

  /** Each session's helper runs since its start, by its name, from one read of the file; none when it cannot be read. */
  private async helperCounts(rows: readonly SessionRow[]): Promise<ReadonlyMap<string, readonly HelperCount[]>> {
    const counts = new Map<string, readonly HelperCount[]>();
    const starts = new Map(rows.map((row) => [row.name, Date.parse(row.startedAt)] as const).filter(([, at]) => !Number.isNaN(at)));
    if (this.deps.helperRuns === undefined || starts.size === 0) return counts;
    const oldest = [...starts.values()].reduce((a, b) => Math.min(a, b));
    const days = Math.max(1, Math.ceil((this.deps.clock.now() - oldest) / DAY_MS));
    const runs = await this.deps.helperRuns(days).catch(() => []);
    for (const [name, startedAt] of starts) {
      const own = runs.filter((run) => run.session === name && run.at >= startedAt && run.result !== "refused");
      if (own.length > 0) counts.set(name, groupHelperRuns(own).map((group) => ({ helper: group.helper, runtime: group.runtime, runs: group.runs.length })));
    }
    return counts;
  }

  private boardTitle(track: string, ticket: string): string | undefined {
    const board = this.boards.get(track)?.value;
    if (board === undefined) return undefined;
    for (const status of TICKET_STATUSES) {
      const card = board.columns[status].find((c) => c.ref.toLowerCase() === ticket);
      if (card !== undefined) return card.title;
    }
    return undefined;
  }

  /** The sessions, and the records of the running ones whose turn ended on a login problem and that nothing resumed yet. */
  private async listSessions(): Promise<{ rows: SessionRow[]; views: readonly SessionView[]; signedOut: readonly SessionRecord[]; error?: string }> {
    try {
      const views = await (await this.deps.sessions()).list();
      return {
        views,
        signedOut: views.filter(stoppedOnLogin).map((v) => v.record),
        rows: views.map((v) => ({
          name: v.record.name,
          role: v.record.role,
          ref: v.record.ref,
          state: v.state,
          startedAt: v.record.startedAt,
          attach: `klyro session attach ${v.record.name}`,
          ...(v.activity !== undefined ? { activity: activityJson(v.activity) } : {}),
          ...trackOf(v.record),
        })),
      };
    } catch (error) {
      return { rows: [], views: [], signedOut: [], error: (error as Error).message };
    }
  }

  /**
   * What the clerk raised to the owner, shown only while the worker is still
   * in the same state since the same time: one that moved on drops off at once.
   * The clerk's own entries (a merge question the inbox refused) match no
   * session: the clerk drops them on the first run that posts the question.
   * They link to the PR (`failedQuestionPull` reads it from the text the
   * clerk wrote), since the question never reached the Decisions page. Each
   * failing run writes them again, so their age shows a clerk that stopped.
   * A pull request of the triage that stands still (`triage-stuck`) is on no
   * track, and the clerk's text already says what to do.
   * A failure on `main` that needs the owner (`main-failure`, `main-failure-cause`) links its issue.
   * A PR stuck in review (`review-stuck`) is its manager's to move, so it is no
   * item in any form, an older clerk's owner entry included.
   */
  private raisedItems(
    raised: readonly RaisedItem[],
    rows: readonly SessionRow[],
    pulls: ReadonlyMap<string, string>,
    runs: ReadonlyMap<string, string>,
    names: NeedNames,
    waits: readonly RunnerWait[],
    /** Whether another item already covers this worker. */
    covered: (e: RaisedItem, row: SessionRow) => boolean,
  ): NeedDraft[] {
    const now = this.deps.clock.now();
    const items: NeedDraft[] = [];
    for (const e of raised) {
      if (e.state === "review-stuck" || (e.session === CLERK_SESSION && e.forManager === true)) continue;
      if (e.session === CLERK_SESSION && e.state === FINDING_ACTION_FAILED) {
        // An accept of a held finding the clerk could not finish: its text says what to do.
        const pull = findingStuckPull(e.text);
        const link = pull === undefined ? undefined : changeUrl(pull);
        items.push({
          kind: "ticket",
          text: `${e.text} (raised ${duration(now - e.at)} ago).`,
          ...names.finding(e, pull),
          ...(link !== undefined ? { link } : {}),
          related: ticketNeedRelated(e.track, e.ticket, rows, pulls, runs, pull === undefined ? undefined : formatChangeRef(pull)),
        });
        continue;
      }
      if (e.session === CLERK_SESSION && e.state === TRIAGE_STUCK) {
        // Its `track` is the pull request, which is on no track; the item about the record itself names none.
        const pull = changeOf(e.track);
        items.push({
          kind: "ticket",
          text: e.text,
          ...names.stuckTriage(e, pull),
          ...(pull !== undefined ? { link: changeUrl(pull) } : {}),
          related: pull !== undefined ? [prLink(formatChangeRef(pull), "no PR named")] : [],
        });
        continue;
      }
      if (e.session === CLERK_SESSION && isMainFailureState(e.state)) {
        const issue = ticketOf(e.ticket);
        items.push({
          kind: "ticket",
          text: e.text,
          ...names.mainFailure(e, issue),
          ...(issue !== undefined ? { link: ticketUrl(issue) } : {}),
          related: issue !== undefined ? [link("ticket", formatTicketRef(issue), ticketUrl(issue))] : [],
        });
        continue;
      }
      if (e.session === CLERK_SESSION && isOwnerMergeState(e.state)) {
        // The owner merges on GitHub, under its rules: no button here merges or approves.
        const pull = ownerMergePull(e.key ?? "");
        const link = pull === undefined ? undefined : changeUrl(pull);
        items.push({
          kind: "ticket",
          text: e.text,
          ...names.ownerMerge(e, pull),
          ...(link !== undefined ? { link } : {}),
          related: ticketNeedRelated(e.track, e.ticket, rows, pulls, runs, pull === undefined ? undefined : formatChangeRef(pull)),
        });
        continue;
      }
      if (e.session === CLERK_SESSION) {
        const pull = failedQuestionPull(e.text);
        const ticket = ticketOf(e.ticket);
        const about = names.failedQuestion(e, pull);
        // A failed question's reason comes from its own field; an entry an older clerk wrote has none and keeps its text.
        if (pull !== undefined && ticket !== undefined && e.reason !== undefined) {
          items.push(this.clerkItem(e, e.reason, pull, ticket, about, { names, rows, pulls, runs }));
          continue;
        }
        const link = pull === undefined ? undefined : changeUrl(pull);
        items.push({
          kind: "ticket",
          text: `${e.text} (raised ${duration(now - e.at)} ago). Klyro asks again on each clerk run; tell the track's manager if it keeps failing.`,
          ...about,
          ...(link !== undefined ? { link } : {}),
          related: ticketNeedRelated(e.track, e.ticket, rows, pulls, runs, pull === undefined ? undefined : formatChangeRef(pull)),
        });
        continue;
      }
      const row = stillStuckRow(e, rows);
      if (row === undefined || covered(e, row)) continue;
      // The stall watchdog's fixed text already says what to do.
      if (e.kind === "stall") {
        items.push({ kind: "session", text: `${e.text}${waitingOn(waits, e.session)}`, ...names.stalled(row, e.since, e.track), actions: sessionActions(row, ["peek", "open-terminal"]), related: sessionNeedRelated(row, rows, pulls) });
        continue;
      }
      items.push({ kind: "session", text: `${e.text}. ${STALLED_TEXT}`, ...names.stalled(row, e.since, e.track), actions: sessionActions(row, ["open-terminal", "peek", "send"]), related: sessionNeedRelated(row, rows, pulls) });
    }
    return items;
  }

  /** The Needs-you item for the clerk's failed merge question, once both its refs parse. `reason` is the clerk's `errorReason`, already escaped and cut, shown as it stored it. */
  private clerkItem(
    e: Escalation,
    reason: string,
    pull: ChangeRef,
    ticket: TicketRef,
    about: NeedAbout,
    page: { readonly names: NeedNames; readonly rows: readonly SessionRow[]; readonly pulls: ReadonlyMap<string, string>; readonly runs: ReadonlyMap<string, string> },
  ): NeedDraft {
    const { names, rows, pulls, runs } = page;
    const ref = formatTicketRef(ticket).toLowerCase();
    const title = names.titleOf(ref);
    const lead = title !== undefined ? `${shown(title)} (${shortRef(formatTicketRef(ticket))})` : shortRef(formatTicketRef(ticket));
    const shortPr = shortRef(formatChangeRef(pull));
    const ago = `raised ${duration(this.deps.clock.now() - e.at)} ago`;
    const worker = rows.find((r) => r.role === "worker" && r.ref.toLowerCase() === ref && r.state !== "exited" && r.state !== "gone");
    const sentences = [
      `The merge question for ${formatTicketRef(ticket)} could not be posted to the inbox (${reason}).`,
      "Klyro asks again on each clerk run; tell the track's manager if it keeps failing.",
    ];
    return {
      ...laidOut(`${lead}: PR `, shortPr, `, ${ago}.`, sentences),
      ...about,
      link: changeUrl(pull),
      ...(worker !== undefined ? { actions: sessionActions(worker, ["open-terminal", "peek"]) } : {}),
      related: ticketNeedRelated(e.track, e.ticket, rows, pulls, runs, formatChangeRef(pull)),
    };
  }

  /**
   * The tickets the clerk holds for merge approval. A failed read counts as
   * no hold, since an unverified merge item is worse than none; its error is
   * kept so the Now view can tell the owner.
   */
  private async mergeHolds(): Promise<{ map: MergeHolds; error?: string }> {
    try {
      return { map: (await this.deps.mergeHolds?.()) ?? new Map() };
    } catch (error) {
      return { map: new Map(), error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** What managers said of their holds. A failed read counts as nothing said; its error is kept so the Now view can tell the owner. */
  private async holdNotes(): Promise<{ map: ReadonlyMap<string, HoldNote>; error?: string }> {
    try {
      return { map: (await this.deps.holdNotes?.()) ?? new Map() };
    } catch (error) {
      return { map: new Map(), error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Each ticket's PR, keyed by lowercased ticket ref: the last `merged` event
   * in its track's log, then the open PR clerk.json recorded, which wins. The
   * clerk's record drops the PR of a ticket somebody else put on hold, so
   * `held` says what the same logs know of it. A failed read adds nothing;
   * this never throws.
   */
  private async relatedPulls(entries: readonly TrackEntry[]): Promise<{ pulls: Map<string, string>; held: Map<string, HeldPull> }> {
    const pulls = new Map<string, string>();
    // Read in parallel; the logs are applied in registry order, so a later track's event still wins.
    const logs = await Promise.all(entries.map((entry) => this.deps.events.read(entry.ref).catch(() => [])));
    for (const events of logs) {
      for (const event of events) {
        if (event.type === "merged" && event.ticket !== undefined && event.pr !== undefined) pulls.set(event.ticket.toLowerCase(), event.pr);
      }
    }
    const open = await (this.deps.openPulls?.() ?? Promise.resolve(new Map<string, string>())).catch(() => new Map<string, string>());
    const held = pullsOnHold(logs);
    for (const [ticket, pr] of open) {
      const key = ticket.toLowerCase();
      pulls.set(key, pr);
      const logged = held.get(key);
      // The clerk's record says which PR is open now, but not that it is no draft: only the log's `pr-opened` of that same PR does.
      held.set(key, { pr, ready: logged?.ready === true && logged.pr?.toLowerCase() === pr.toLowerCase() });
    }
    return { pulls, held };
  }

  /** Each ticket's CI run link from `ciRuns`; a failed read adds nothing, so this never throws. */
  private async ciRunLinks(): Promise<ReadonlyMap<string, string>> {
    return (this.deps.ciRuns?.() ?? Promise.resolve(new Map<string, string>())).catch(() => new Map<string, string>());
  }

  /**
   * The setup checks, kept for HEALTH_TTL_MS unless `refresh`; the Now and Health views and the navigation share them.
   * A read that comes while they run waits for that run, so two reads at once run them once.
   */
  async checks(refresh: boolean): Promise<readonly HealthCheck[]> {
    return this.readChecks({ refresh });
  }

  private async readChecks(mode: ReadMode): Promise<readonly HealthCheck[]> {
    const now = this.deps.clock.now();
    if (mode.refresh !== true) {
      const kept = mode.count === true ? this.checksForCount(now) : youngerThan(this.health, HEALTH_TTL_MS, now);
      if (kept !== undefined) return kept.value;
      if (this.running !== undefined) return (await this.running).value;
    }
    const run = this.runChecks();
    this.running = run;
    const { value, failed } = await run;
    // A run a refresh overtook is not kept.
    if (this.running === run) {
      this.running = undefined;
      // A failed run is no copy for a view, which tries again at once; the count waits COUNT_RETRY_MS.
      this.failedChecks = failed ? { at: now, value } : undefined;
      if (!failed) this.health = { at: now, value };
    }
    return value;
  }

  /**
   * The kept checks the count uses: the copy a view would use, else the last
   * run when it failed, for COUNT_RETRY_MS, else a copy up to COUNT_TTL_MS old.
   */
  private checksForCount(now: number): Kept<readonly HealthCheck[]> | undefined {
    const kept = youngerThan(this.health, HEALTH_TTL_MS, now);
    if (kept !== undefined) return kept;
    return this.failedChecks !== undefined ? youngerThan(this.failedChecks, COUNT_RETRY_MS, now) : youngerThan(this.health, COUNT_TTL_MS, now);
  }

  /** Runs the setup checks; it never throws. */
  private async runChecks(): Promise<ChecksRun> {
    try {
      return { value: await this.deps.doctor(), failed: false };
    } catch (error) {
      return { value: [{ name: "setup checks", status: "fail", detail: (error as Error).message }], failed: true };
    }
  }

  /** Whether the track has a manager running, and how many events it has not handled. */
  private async managerCheck(entry: TrackEntry, sessions: readonly SessionRow[]): Promise<ManagerCheck> {
    const ref = formatTicketRef(entry.ref);
    const name = `manager ${ref}`;
    const manager = managerOf(entry, sessions);
    if (entry.switches.paused) return { check: { name, status: "ok", detail: "the track is paused" } };
    if (manager === undefined || manager.state === "exited" || manager.state === "gone") {
      return { check: { name, status: "warn", detail: "no manager is running", actions: [{ id: "start-manager", label: "Start manager", issue: ref }] } };
    }
    const [events, cursor] = await Promise.all([this.deps.events.read(entry.ref), this.deps.events.cursor(entry.ref)]);
    const waiting = events.filter((e) => e.id > cursor).length;
    // A manager that waits on a prompt, went quiet or stalled on an API error handles no events: only the owner can clear it.
    if (manager.activity !== undefined && OWNER_NOW.has(manager.activity.state)) {
      return {
        check: {
          name,
          status: "warn",
          detail: `${manager.name} is ${shortActivityText(manager.activity, this.deps.clock.now())}; it handles no events until this clears`,
          actions: sessionActions(manager, ["open-terminal", "peek", "send"]),
        },
        ...(manager.activity.since !== undefined ? { since: manager.activity.since } : {}),
      };
    }
    if (manager.state !== "running") return { check: { name, status: "warn", detail: `${manager.name} is ${manager.state}` } };
    return { check: { name, status: "ok", detail: waiting === 0 ? "listening; no events waiting" : `listening; ${waiting} event${waiting === 1 ? "" : "s"} not handled yet` } };
  }
}

/** One run of the setup checks; a failed one holds a single check that says why. */
interface ChecksRun {
  readonly value: readonly HealthCheck[];
  readonly failed: boolean;
}

/** The kept copy while it is younger than `ttl`. */
function youngerThan<T>(kept: Kept<T> | undefined, ttl: number, now: number): Kept<T> | undefined {
  return kept !== undefined && now - kept.at < ttl ? kept : undefined;
}

/** Waiting tickets named on a stalled session's item at most; the rest are counted. */
const WAITING_SHOWN = 5;

/**
 * `; <n> ready tickets wait on it: <refs>` for the ready tickets the runner
 * holds behind `session`'s stall, or "" when none does. The waits are live
 * ones only: context.ts joins them with clerk.json's stall on session, cause and start.
 */
function waitingOn(waits: readonly RunnerWait[], session: string): string {
  const held = waits.filter((w) => w.session.toLowerCase() === session.toLowerCase()).map((w) => w.ticket);
  if (held.length === 0) return "";
  const rest = held.length > WAITING_SHOWN ? `; and ${held.length - WAITING_SHOWN} more` : "";
  return `; ${held.length === 1 ? "1 ready ticket waits" : `${held.length} ready tickets wait`} on it: ${held.slice(0, WAITING_SHOWN).join(", ")}${rest}`;
}

/** The PR a request, an event or a decision names, or undefined when it names none or it does not parse. */
function changeOf(pr: string | undefined): ChangeRef | undefined {
  if (pr === undefined) return undefined;
  try {
    return parseChangeRef(pr);
  } catch {
    return undefined;
  }
}

/** The ticket the clerk recorded on its escalation or an event, or undefined when it recorded none or it does not parse. */
function ticketOf(ticket: string | undefined): TicketRef | undefined {
  if (ticket === undefined) return undefined;
  try {
    return parseTicketRef(ticket);
  } catch {
    return undefined;
  }
}

/** A clerk item laid out: the header around the short PR ref, then the reason; `text` is the same words on one line. */
function laidOut(before: string, ref: string, after: string, reason: readonly string[]): Pick<NeedItem, "kind" | "text" | "parts"> {
  return { kind: "ticket", text: [`${before}${ref}${after}`, ...reason].join(" "), parts: { before, ref, after, reason } };
}

/** Activity states of a manager or the triage that only the owner can clear. */
const OWNER_NOW: ReadonlySet<string> = new Set(["waiting-permission", "waiting-input", "quiet", "stalled"]);

/** How much of a session's question or error an Inbox item shows; the session's terminal, which the item opens, has all of it. */
const DETAIL_SHOWN = 200;

/** `activityText` with its `detail` cut for an Inbox item. */
function shortActivityText(activity: ActivityJson, now: number): string {
  return activityText(activity.detail === undefined ? activity : { ...activity, detail: cutAtWord(activity.detail, DETAIL_SHOWN) }, now);
}

/** The track's manager session, live or ended. */
function managerOf(entry: TrackEntry, rows: readonly SessionRow[]): SessionRow | undefined {
  const ref = formatTicketRef(entry.ref).toLowerCase();
  return rows.find((s) => s.role === "manager" && s.ref.toLowerCase() === ref);
}

/** Whether the manager handles no events until the owner acts, as `managerCheck` warns. */
function managerStuck(manager: SessionRow | undefined): boolean {
  return manager === undefined || manager.state !== "running" || (manager.activity !== undefined && OWNER_NOW.has(manager.activity.state));
}

/** The session a raised item is about, while it is still in the same state since the same time. */
function stillStuckRow(e: RaisedItem, rows: readonly SessionRow[]): SessionRow | undefined {
  const row = rows.find((r) => r.name === e.session);
  return row?.activity?.state === e.state && row.activity.since === new Date(e.since).toISOString() ? row : undefined;
}

/** The one item for every session that stopped on a login problem. */
function loginItem(rows: readonly SessionRow[]): NeedItem {
  const [first] = rows;
  const one = rows.length === 1;
  return {
    kind: "session",
    text:
      `${rows.length} session${one ? "" : "s"} stopped on ${LOGIN_PROBLEM}. Sign in again in ${one ? "its terminal" : "the terminal of any one of them"}; ` +
      `Klyro then tells ${one ? "it" : "each"} to carry on at its next clerk run, unless a line is typed in its prompt: send or clear that yourself.`,
    actions: first === undefined ? [] : sessionActions(first, ["open-terminal", "peek"]),
    related: rows.filter((row) => row.role !== "triage").map((row) => sessionLink(row.role === "worker" ? "worker-session" : "manager-session", row)),
  };
}

/** What to do about a session that stalled on an API error. */
const STALLED_TEXT = "Open its terminal, fix the login if it asks for one, and tell it to carry on.";

type SessionActionId = "open-terminal" | "peek" | "send";
const SESSION_LABELS: Readonly<Record<SessionActionId, string>> = {
  "open-terminal": "Open terminal",
  peek: "Peek",
  send: "Send message",
};

/** Buttons for one session, in the order given. */
function sessionActions(row: Pick<SessionRow, "name" | "role">, ids: readonly SessionActionId[]): OwnerAction[] {
  return ids.map((id) => ({ id, label: SESSION_LABELS[id], session: row.name, role: row.role }));
}

/** Puts each worker's activity on its working and review cards; a working ticket with no worker says so. */
function withActivity(board: TrackBoard, rows: readonly SessionRow[]): TrackBoard {
  const decorate = (status: TicketStatusName) =>
    board.columns[status].map((card): TicketCard => {
      const row = liveWorker(card.ref, rows);
      if (row?.activity !== undefined) return { ...card, activity: row.activity };
      return status === "working" ? { ...card, activity: { state: "no-worker" } } : card;
    });
  return { ...board, columns: { ...board.columns, working: decorate("working"), review: decorate("review") } };
}

/**
 * The href itself when the browser may open it: a Klyro route (one leading
 * `/`, not `//` or `/\`, which leave the site) or an https URL. Undefined otherwise.
 */
export function safeHref(href: string): string | undefined {
  if (href.startsWith("/")) return href[1] !== "/" && href[1] !== "\\" ? href : undefined;
  try {
    return new URL(href).protocol === "https:" ? href : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a session row is still running: not exited and not gone. */
function isLive(row: SessionRow): boolean {
  return row.state !== "exited" && row.state !== "gone";
}

/** The link to a session's row on the Sessions page, its name encoded so it cannot change the route. */
function sessionLink(kind: "worker-session" | "manager-session", row: SessionRow): RelatedLink {
  return link(kind, row.name, `/sessions?session=${encodeURIComponent(row.name)}`);
}

/** A link entry whose href passed `safeHref`, or the reason it was dropped. */
function link(kind: RelatedLink["kind"], label: string, href: string): RelatedLink {
  const safe = safeHref(href);
  return safe !== undefined ? { kind, label, href: safe } : { kind, label, missing: "link is not https" };
}

/** A PR entry for a recorded PR ref when it parses; "not a PR ref" when it does not, or `missing` when none is recorded. */
function prLink(pr: string | undefined, missing: string): RelatedLink {
  if (pr !== undefined) {
    try {
      const ref = parseChangeRef(pr);
      return link("change", formatChangeRef(ref), changeUrl(ref));
    } catch {
      // A ref that does not parse never becomes a link.
      return { kind: "change", label: "PR", missing: "not a PR ref" };
    }
  }
  return { kind: "change", label: "PR", missing };
}

/** The links of a `merged` or `ticket-closed` event in `track`'s log: the track, the ticket and the PR. */
function mergeRelated(track: TicketRef, event: KlyroEvent): RelatedLink[] {
  return [
    link("track", formatTicketRef(track), ticketUrl(track)),
    event.ticket !== undefined ? refLink("ticket", event.ticket, "Ticket") : { kind: "ticket", label: "Ticket", missing: "no ticket recorded" },
    prLink(event.pr, event.type === "ticket-closed" ? "closed without a PR" : "no PR recorded"),
  ];
}

/** When `ticket` was first claimed before `merged`, in the same log; undefined when that event is gone. */
function firstClaim(log: readonly KlyroEvent[], ticket: TicketRef, merged: KlyroEvent): number | undefined {
  const times = log.flatMap((e) => {
    if (e.type !== "claimed" || Date.parse(e.at) > Date.parse(merged.at)) return [];
    const claimed = ticketOf(e.ticket);
    return claimed !== undefined && sameTicket(claimed, ticket) ? [Date.parse(e.at)] : [];
  });
  return times.length === 0 ? undefined : Math.min(...times);
}

/** A ticket's PR entry: the recorded PR when its ref parses, or why there is none. */
function pullLink(ticket: string, pulls: ReadonlyMap<string, string>, missing: string): RelatedLink {
  return prLink(pulls.get(ticket.toLowerCase()), missing);
}

/** A card's PR entry; before review a missing PR is expected. */
function changeLink(card: TicketCard, status: TicketStatusName, pulls: ReadonlyMap<string, string>): RelatedLink {
  const early = status === "new" || status === "ready" || status === "working";
  return pullLink(card.ref, pulls, early ? "no PR yet" : "no PR known to Klyro");
}

/** The PR of a ticket if it is on hold, as Klyro last saw it; `ready` when that PR was open and no draft. */
interface HeldPull {
  readonly pr: string | undefined;
  readonly ready: boolean;
}

/**
 * Each ticket's PR as the tracks' logs tell it, by lowercase ref: that of its newest `pr-opened` or `merged` event, and
 * after a `pr-closed` the last one merged. Of two events at the same time, the later in a log or in the later log counts.
 */
function pullsOnHold(logs: readonly (readonly KlyroEvent[])[]): Map<string, HeldPull> {
  const newest = new Map<string, KlyroEvent>();
  const merged = new Map<string, KlyroEvent>();
  const keep = (events: Map<string, KlyroEvent>, ticket: string, event: KlyroEvent) => {
    const kept = events.get(ticket);
    if (kept === undefined || Date.parse(event.at) >= Date.parse(kept.at)) events.set(ticket, event);
  };
  for (const event of logs.flat()) {
    if (event.ticket === undefined || event.pr === undefined) continue;
    const ticket = event.ticket.toLowerCase();
    if (event.type === "merged") keep(merged, ticket, event);
    if (event.type === "merged" || event.type === "pr-opened" || event.type === "pr-closed") keep(newest, ticket, event);
  }
  return new Map([...newest].map(([ticket, event]) => [ticket, { pr: (event.type === "pr-closed" ? merged.get(ticket) : event)?.pr, ready: event.type === "pr-opened" }]));
}

/** A track or ticket entry for a ref read from a session record, or why it is not a link. */
function refLink(kind: "track" | "ticket", text: string, fallback: string): RelatedLink {
  try {
    const ref = parseTicketRef(text);
    return link(kind, formatTicketRef(ref), ticketUrl(ref));
  } catch {
    return { kind, label: fallback, missing: "not a ticket ref" };
  }
}

/** A decision's place on the Decisions page, the id encoded so it cannot change the route. */
function decisionHref(id: string): string {
  return `/inbox?id=${encodeURIComponent(id)}`;
}

/** A decision entry: its place on the Decisions page, the id encoded so it cannot change the route. */
export function decisionLink(id: string): RelatedLink {
  return link("decision", id, decisionHref(id));
}

/** A decision's links: its track, ticket and PR, or why each is missing; one about a PR of the triage has no track and no ticket entry. Built from the decision alone. */
export function decisionRelated(posted: { readonly track: string; readonly ticket?: string | undefined; readonly pr?: string | undefined; readonly triage?: true | undefined }): RelatedLink[] {
  if (posted.triage === true) return [{ kind: "track", label: "Triage", missing: "on no track" }, prLink(posted.pr, "no PR named")];
  return [
    refLink("track", posted.track, "Track"),
    posted.ticket !== undefined ? refLink("ticket", posted.ticket, "Ticket") : { kind: "ticket", label: "Ticket", missing: "no ticket named" },
    prLink(posted.pr, "no PR named"),
  ];
}

/** Decision views as GET /decisions serves them, on the localhost page and over Tailscale: each with its links. */
export function withDecisionRelated<T extends { readonly decision: { readonly posted: Parameters<typeof decisionRelated>[0] } }>(views: readonly T[]): (T & { readonly related: RelatedLink[] })[] {
  return views.map((v) => ({ ...v, related: decisionRelated(v.decision.posted) }));
}

/** Typed from the config's gates, so one added there and not to the page's list does not compile. */
const managerGates: { readonly [K in DecidableAskFirst]: `gates.${(typeof ASK_FIRST_GATES)[K]}` } = MANAGER_GATES;

/** The settings that decide when Klyro asks before it merges a pull request of the triage, and which answer counts. */
const TRIAGE_QUESTION_SETTINGS = ["selfImprovement.autoMerge", "selfImprovement.requireSignature", "selfImprovement.qualityGate", "gates.sensitiveExcept", "gates.holdNewDependencies", "updates.auto", "updates.channel"] as const;

/**
 * The settings that can change when Klyro asks this decision's question, or which answer to it counts, picked by what the decision is and never by
 * its text, which a session may have written. None for a question no setting changes.
 */
export function decisionSettings(decision: Pick<Decision, "posted">): DecisionSetting[] {
  const { askFirst, track, trust } = decision.posted;
  // The first key stops it for a pull request in which nothing asks; the second says whether an unsigned answer counts, and is named also while it is on; the third says whether it is ready without a passed gate; the others change what asks while the first is on.
  if (isTriageQuestion(decision)) return TRIAGE_QUESTION_SETTINGS.map((key) => ({ key }));
  if (isTicketMergeQuestion(decision)) return [{ key: "track.autoMerge", track }, { key: "gates.sensitiveExcept" }];
  if (isClerkAcceptQuestion(decision)) return [{ key: "gates.acceptResults" }];
  if (isClerkFindingQuestion(decision)) return [{ key: "gates.upheldFindings" }];
  if (askFirst === "message-people" || askFirst === "breaking-changes") return [{ key: managerGates[askFirst] }];
  // The gate covers worker folders only: a manager's folder always asks.
  if (trust?.role === "worker") return [{ key: "gates.folderTrust" }];
  return [];
}

/** Decision views with the settings behind each; GET /decisions serves them only where Settings is served too. */
export function withDecisionSettings<T extends { readonly decision: Pick<Decision, "posted"> }>(views: readonly T[]): (T & { readonly settings?: DecisionSetting[] })[] {
  return views.map((v) => {
    const settings = decisionSettings(v.decision);
    return settings.length === 0 ? v : { ...v, settings };
  });
}

/** A finding entry: its row on the Improve page, the id encoded so it cannot change the route. */
export function findingLink(id: string): RelatedLink {
  return link("finding", id, `/system?tab=improve&finding=${encodeURIComponent(id)}`);
}

/** A finding's links: its row, and the ticket that took it in, or an unfinished promotion's track and issue, or why each is missing; built from the finding alone. */
export function findingRelated(id: string, promotion: { readonly track: string; readonly issue?: string | undefined } | undefined, taken?: string): RelatedLink[] {
  if (taken !== undefined) return [findingLink(id), refLink("ticket", taken, "Ticket")];
  if (promotion === undefined) return [findingLink(id), { kind: "ticket", label: "Ticket", missing: "not promoted" }];
  return [
    findingLink(id),
    refLink("track", promotion.track, "Track"),
    promotion.issue !== undefined ? refLink("ticket", promotion.issue, "Ticket") : { kind: "ticket", label: "Ticket", missing: "promoted; no issue made yet" },
  ];
}

/** A title that came from a read, or undefined when it is no text or blank. */
export function titleText(title: unknown): string | undefined {
  return typeof title === "string" && title.trim() !== "" ? title : undefined;
}

/** A track's or ticket's ref in canonical lowercase form, or undefined when it does not parse. */
export function refKey(ref: string): string | undefined {
  try {
    return formatTicketRef(parseTicketRef(ref)).toLowerCase();
  } catch {
    return undefined;
  }
}

/** A session's related links: a worker's track, ticket, manager session and PR; a manager's track; none for other roles. */
function sessionRelated(row: SessionRow, rows: readonly SessionRow[], pulls: ReadonlyMap<string, string>): RelatedLink[] {
  if (row.role === "manager") return [refLink("track", row.ref, "Track")];
  if (row.role !== "worker") return [];
  return [
    row.track === undefined ? { kind: "track", label: "Track", missing: "no track recorded" } : refLink("track", row.track, "Track"),
    refLink("ticket", row.ref, "Ticket"),
    managerLink(row.track === undefined ? undefined : refKey(row.track), rows),
    pullLink(row.ref, pulls, "no PR known to Klyro"),
  ];
}

/** The live worker session of a ticket, matched ignoring case, or undefined. */
function liveWorker(ref: string, rows: readonly SessionRow[]): SessionRow | undefined {
  return rows.find((r) => r.role === "worker" && r.ref.toLowerCase() === ref.toLowerCase() && isLive(r));
}

/** The manager-session entry of a track (its lowercase key): its live manager's session, or why there is none. */
function managerLink(key: string | undefined, rows: readonly SessionRow[]): RelatedLink {
  const row = key === undefined ? undefined : rows.find((r) => r.role === "manager" && isLive(r) && refKey(r.ref) === key);
  return row !== undefined
    ? sessionLink("manager-session", row)
    : { kind: "manager-session", label: "Manager session", missing: "no manager running" };
}

/** The worker-session entry of a ticket: its live worker's session, or why there is none. */
function workerLink(ref: string, rows: readonly SessionRow[]): RelatedLink {
  const row = liveWorker(ref, rows);
  return row !== undefined
    ? sessionLink("worker-session", row)
    : { kind: "worker-session", label: "Worker session", missing: "no worker running" };
}

/** A ticket's failed CI run on its PR's current head: one entry when `runs` holds a URL for it, none otherwise; anything but a CI run page on the ticket's code host (checked by its ref codec; the PR may be in another repository) is never an href. */
function ciRunEntry(ticket: string, runs: ReadonlyMap<string, string>): RelatedLink[] {
  const value = runs.get(ticket.toLowerCase());
  if (value === undefined) return [];
  let href: string | undefined;
  try {
    href = ticketHostRunUrl(parseTicketRef(ticket), value);
  } catch {
    href = undefined;
  }
  return [href !== undefined ? link("ci-run", "CI run", href) : { kind: "ci-run", label: "CI run", missing: "not a GitHub Actions run" }];
}

/** A Needs-you item's links for a ticket: its track, issue, worker session, PR and failed CI run; only the track when it names no ticket. */
function ticketNeedRelated(track: string, ticket: string | undefined, rows: readonly SessionRow[], pulls: ReadonlyMap<string, string>, runs: ReadonlyMap<string, string>, pr?: string): RelatedLink[] {
  if (ticket === undefined) return [refLink("track", track, "Track")];
  return [
    refLink("track", track, "Track"),
    refLink("ticket", ticket, "Ticket"),
    workerLink(ticket, rows),
    pr !== undefined ? prLink(pr, "no PR known to Klyro") : pullLink(ticket, pulls, "no PR known to Klyro"),
    ...ciRunEntry(ticket, runs),
  ];
}

/** A Needs-you item's links for a session: the session itself, then its own related links; none for the triage. */
function sessionNeedRelated(row: SessionRow, rows: readonly SessionRow[], pulls: ReadonlyMap<string, string>): RelatedLink[] {
  if (row.role !== "worker" && row.role !== "manager") return [];
  const kind = row.role === "worker" ? "worker-session" : "manager-session";
  return [sessionLink(kind, row), ...sessionRelated(row, rows, pulls)];
}

/** A manager check's links: the track and its live manager session. */
function managerNeedRelated(entry: TrackEntry, rows: readonly SessionRow[]): RelatedLink[] {
  return [link("track", formatTicketRef(entry.ref), ticketUrl(entry.ref)), managerLink(formatTicketRef(entry.ref).toLowerCase(), rows)];
}

/** Puts each session row's related links on it, in new row objects. */
function withSessionRelated(rows: readonly SessionRow[], pulls: ReadonlyMap<string, string>): SessionRow[] {
  return rows.map((row) => ({ ...row, related: sessionRelated(row, rows, pulls) }));
}

/**
 * Puts each card's related links on it, in new board objects: its track, its issue, its worker session, its PR and its
 * failed CI run. A held card's PR comes from `held`, and the card says when that one is ready.
 */
function withRelated(board: TrackBoard, rows: readonly SessionRow[], pulls: ReadonlyMap<string, string>, held: ReadonlyMap<string, HeldPull>, runs: ReadonlyMap<string, string>): TrackBoard {
  const columns: Record<TicketStatusName, readonly TicketCard[]> = { ...board.columns };
  for (const status of TICKET_STATUSES) {
    columns[status] = board.columns[status].map((card): TicketCard => {
      const onHold = status === "held" ? held.get(card.ref.toLowerCase()) : undefined;
      const change = status === "held" ? prLink(onHold?.pr, "no PR known to Klyro") : changeLink(card, status, pulls);
      const related: RelatedLink[] = [
        link("track", board.ref, board.url),
        link("ticket", card.ref, card.url),
        workerLink(card.ref, rows),
        change,
        ...ciRunEntry(card.ref, runs),
      ];
      // A ref that does not parse has no href, and is no PR to count on.
      return { ...card, ...(onHold?.ready === true && change.href !== undefined ? { readyPull: true as const } : {}), related };
    });
  }
  return { ...board, columns };
}

/** The most of an owner's note a held reason shows. */
const NOTE_MAX = 200;

/** Where a held ticket's wait links, and the merge question that link opens, when it opens one. */
interface MergeWait {
  readonly link: string;
  readonly decision?: string;
}

/**
 * Where a held ticket waits for the owner's merge approval, or undefined when
 * it does not. Only the clerk's own record (clerk.json heldForMerge) makes a
 * ticket wait and says which decision is its merge question: any session can
 * post one that looks like it, so no other decision is searched. While that
 * question is in the store, the ticket waits only until it is withdrawn or its
 * answer acted on, whatever the answer; the link opens it and `decision` names
 * it. With no question recorded, or one not in the store, the owner's approval
 * may still be missing: the link is then the recorded PR, or the ticket. Where
 * the track takes unsigned approvals, one of the PR's current head ends the
 * wait too.
 */
function mergeWait(t: TicketCard, holds: MergeHolds, decisions: readonly Decision[], requireSignature: boolean): MergeWait | undefined {
  const hold = holds.get(t.ref.toLowerCase());
  if (hold === undefined || (hold.approved === true && !requireSignature)) return undefined;
  const { pr, question } = hold;
  const asked = question !== undefined ? decisions.find((d) => d.posted.id === question) : undefined;
  if (asked !== undefined) {
    const waits = asked.status === "open" || (asked.status === "answered" && asked.acted === undefined);
    return waits ? { link: decisionHref(asked.posted.id), decision: asked.posted.id } : undefined;
  }
  if (pr === undefined) return { link: t.url };
  try {
    return { link: changeUrl(parseChangeRef(pr)) };
  } catch {
    return { link: t.url };
  }
}

/** Why a held ticket is held, when Klyro knows, by the first of: the clerk waits on the owner's merge approval, what its manager said of the hold, the owner's last answer about it. */
function heldFields(t: TicketCard, waits: ReadonlyMap<string, MergeWait>, notes: ReadonlyMap<string, HoldNote>, decisions: readonly Decision[]): Pick<TicketCard, "heldReason" | "hold"> {
  const key = t.ref.toLowerCase();
  // A ticket whose merge answer the clerk acts on next run is not in `waits`: the note or the answer below is the reason.
  if (waits.has(key)) return { heldReason: "waits for your merge approval" };
  const hold = notes.get(key);
  if (hold !== undefined) return { hold };
  const heldReason = answerReason(key, decisions);
  return heldReason !== undefined ? { heldReason } : {};
}

/** The owner's last answer about a ticket, by its lowercased ref, as a reason it is held. */
function answerReason(key: string, decisions: readonly Decision[]): string | undefined {
  let last: Decision | undefined;
  for (const d of decisions) {
    if (d.status !== "answered" || d.answer === undefined || d.posted.ticket?.toLowerCase() !== key) continue;
    if (last?.answer === undefined || d.answer.at > last.answer.at) last = d;
  }
  if (last?.answer === undefined) return undefined;
  const label = optionLabel(last, last.answer.chosen);
  let note = last.answer.note.trim().replace(/\s+/g, " ");
  if (note.length > NOTE_MAX) note = `${note.slice(0, NOTE_MAX - 3)}...`;
  return `held after your answer to ${last.posted.id}: ${label}${note !== "" ? ` - ${note}` : ""}`;
}

/** Puts why it is held on each held card, in new board objects: the kept boards stay as read. */
function withHeldReasons(board: TrackBoard, waits: ReadonlyMap<string, MergeWait>, notes: ReadonlyMap<string, HoldNote>, decisions: readonly Decision[]): TrackBoard {
  const held = board.columns.held.map((card): TicketCard => ({ ...card, ...heldFields(card, waits, notes, decisions) }));
  return { ...board, columns: { ...board.columns, held } };
}

function toBoard(entry: TrackEntry, view: TrackView): TrackBoard {
  const columns = emptyColumns();
  for (const ticket of view.track.tickets) columns[ticket.status].push(toCard(ticket));
  return {
    ref: formatTicketRef(entry.ref),
    title: view.track.title,
    url: view.track.url,
    paused: entry.switches.paused,
    requireSignature: entry.switches.requireSignature,
    fresh: view.fresh,
    fetchedAt: view.track.fetchedAt,
    columns,
  };
}

function toCard(ticket: Ticket): TicketCard {
  const why = ticket.status === "ready" ? whyNotStartable(ticket) : undefined;
  const open = ticket.blockedBy.filter((b) => !b.closed).map((b) => formatTicketRef(b.ref));
  return {
    ref: formatTicketRef(ticket.ref),
    title: ticket.title,
    url: ticket.url,
    askBeforeMerge: ticket.askBeforeMerge,
    blocked: why !== undefined,
    urgent: !ticket.closed && isUrgent(ticket),
    ...(ticket.closed ? { closed: true as const } : {}),
    ...(!ticket.closed && (open.length > 0 || ticket.blockersUnread > 0) ? { blockers: { open, unread: ticket.blockersUnread } } : {}),
    ...(ticket.statusProblem !== undefined ? { problem: ticket.statusProblem } : {}),
  };
}

function emptyColumns(): Record<TicketStatusName, TicketCard[]> {
  return { new: [], ready: [], working: [], review: [], held: [], done: [] };
}

function emptyBoard(entry: TrackEntry, error: string): TrackBoard {
  return {
    ref: formatTicketRef(entry.ref),
    title: "",
    url: ticketUrl(entry.ref),
    paused: entry.switches.paused,
    requireSignature: entry.switches.requireSignature,
    fresh: false,
    error,
    columns: emptyColumns(),
  };
}

/** The track a session works for: a manager's own ref, a worker's track when the runner recorded it. */
function trackOf(record: { readonly role: string; readonly ref: string; readonly track?: string | undefined }): { track?: string } {
  const track = record.role === "manager" ? record.ref : record.track;
  return track !== undefined ? { track } : {};
}

/**
 * Each page setting's default, written as the page sends a value: null as "null",
 * a string as it is, anything else as JSON. timeZone's default is the server's own zone.
 */
function configDefaults(): Record<WebConfigKey, string> {
  const defaults = parseConfig({});
  return Object.fromEntries(WEB_CONFIG_KEYS.map((key) => [key, sentValue(getConfigValue(defaults, key))])) as Record<WebConfigKey, string>;
}
