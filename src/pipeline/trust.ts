import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Clock } from "../clock.js";
import type { KlyroConfig } from "../config.js";
import type { Inbox } from "../decisions/inbox.js";
import { type Decision, isRepoTrustDecision, isTrustDecision, REPO_TRUST_ASK_EACH_TIME, type TrustTarget } from "../decisions/model.js";
import type { EventBus, NewEvent } from "../events/bus.js";
import { FOLDER_TRUST_GATE, folderTrustDetail, onRuntime } from "../gates.js";
import { StatusConflictError } from "../tracker/tracker.js";
import { worktreePathIn } from "../sessions/git.js";
import { DEFAULT_RUNTIME_SCREEN } from "../runtimes/default-screen.js";
import { sessionScreen } from "../runtimes/index.js";
import type { RuntimeScreen, TrustProblem } from "../runtimes/types.js";
import { type SessionService, type SessionView, TrustKeySentError, type TrustPromptTarget } from "../sessions/service.js";
import { formatTicketRef, parseTicketRef, type TicketRef, ticketIdentity, ticketPathSegments, ticketRepoKey } from "../refs.js";
import type { TrackService } from "../tracks/service.js";
import { isNotFound } from "../fsutil.js";
import { safeText } from "../text.js";
import { type ActiveApproval, expiryReason, type FolderTrustSource, folderTrustSource, isFolderTrustKind, projectConfigNames, standingApproval } from "./repo-trust.js";
import { type ClerkState, type ClerkStateStore, SENT_RETENTION_MS } from "./state.js";

/** Which of `names` (a runtime's `projectConfig`) exist under `folder`: lstat only, never read; an error other than not-found counts as present. */
async function projectConfigIn(folder: string, names: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const name of names) {
    try {
      await lstat(join(folder, name));
      found.push(name);
    } catch (error) {
      if (!isNotFound(error)) found.push(name);
    }
  }
  return found;
}

/**
 * Whether a runtime gets the folder-trust rules made for Codex, which trusts
 * the whole clone and may run a project's hooks outside its sandbox: every
 * kind but Claude Code (docs/runtimes.md names the rules).
 */
function codexTrustRules(runtime: RuntimeScreen): boolean {
  return runtime.kind !== "claude-code";
}

/**
 * The project settings that keep Klyro from answering the prompt, each with
 * where it is: on a runtime other than Claude Code, all of its
 * `projectConfig` in the session's real folder and its real clone, since such
 * a runtime may run their hooks outside its sandbox. Anything that cannot be
 * ruled out counts as there. For Claude Code none: its question names them.
 */
async function blockingConfig(runtime: RuntimeScreen, record: SessionView["record"]): Promise<string[]> {
  if (!codexTrustRules(runtime)) return [];
  const names = runtime.reader.trust.projectConfig;
  const places =
    record.worktree === undefined
      ? [{ folder: record.cwd, where: "its folder" }]
      : [
          { folder: record.cwd, where: "its worktree" },
          { folder: record.worktree.repoDir, where: "its clone" },
        ];
  const found: string[] = [];
  for (const { folder, where } of places) {
    const real = await realpath(folder).catch(() => undefined);
    const there = real === undefined ? names : await projectConfigIn(real, names);
    found.push(...there.map((name) => `${name} in ${where}`));
  }
  return found;
}

/**
 * How long after the owner's signed `trust` answer was marked acted on the
 * clerk may press the prompt again when no key was sent: one clerk period
 * (the clerk job runs every 10 minutes, src/install.ts).
 */
export const TRUST_RETRY_MS = 10 * 60_000;

/** The trust question's longest text (`question: text(300)`, src/decisions/model.ts). */
const QUESTION_MAX = 300;

/**
 * The id of the trust decision for one session instance and folder:
 * `trust-` and the first 16 hex characters of a sha256 over the lowercased
 * session name, its start and the folder as given.
 */
export function trustDecisionId(trust: Pick<TrustTarget, "session" | "startedAt" | "folder">): string {
  const hash = createHash("sha256").update(`${trust.session.toLowerCase()}\0${trust.startedAt}\0${trust.folder}`).digest("hex");
  return `trust-${hash.slice(0, 16)}`;
}

/** Whether `id` is `base`, or `base-N` with N a decimal of 2 or more and no leading zero: the only ids the store writes under `base`. */
function idMatches(id: string, base: string): boolean {
  if (id === base) return true;
  if (!id.startsWith(`${base}-`)) return false;
  const n = id.slice(base.length + 1);
  return /^[1-9][0-9]*$/.test(n) && Number(n) >= 2;
}

/** What the trust watch needs from the clerk's dependencies. */
export interface TrustDeps {
  readonly sessions: Pick<SessionService, "trustProblems" | "answerTrust" | "stop">;
  readonly tracks: Pick<TrackService, "setStatus">;
  readonly inbox?: Pick<Inbox, "post" | "viewOf" | "store">;
  readonly state: Pick<ClerkStateStore, "write">;
  /** Where a press under the owner's standing approval is reported (`repo-trust-used`). */
  readonly events: Pick<EventBus, "append">;
  readonly stateDir: string;
  readonly clock: Clock;
  readonly dryRun?: boolean;
  /** The repositories whose new worker folders the owner lets the clerk trust without asking; missing means none. */
  readonly gates?: Pick<KlyroConfig["gates"], "folderTrust">;
  /** The screen reader, display name and kind of the runtime a session runs on; unset, `sessionScreen`. */
  readonly screens?: (record: SessionView["record"]) => RuntimeScreen;
}

export interface TrustReport {
  readonly actions: string[];
  readonly notes: string[];
}

const REASON = {
  ended: "the session ended or was restarted",
  left: "the session left the trust prompt",
  folder: "the folder line no longer matches",
  turn: "the session has had a turn or shows another menu",
  unsigned: "the answer is not signed",
} as const;

/** The reason when the cursor is not where the runtime's prompt starts it. */
function cursorReason({ reader: { trust } }: RuntimeScreen): string {
  return `the cursor is not on "${trust.startsOn === "no" ? trust.noOption : trust.option}"`;
}

/**
 * Asks the owner, through a trust decision in the inbox, whether to trust the
 * folder of a worker or manager stopped at its runtime's folder-trust prompt;
 * acts only on a passkey-signed answer; and withdraws questions that went
 * stale. Runs once per clerk run, after the session watch, with the run's
 * session list (minus sessions it stopped) and the registered tracks. Code
 * only: no model call, and no GitHub except to hold a ticket.
 */
export async function watchTrust(
  deps: TrustDeps,
  state: ClerkState,
  report: TrustReport,
  sessions: readonly SessionView[],
  tracks: readonly string[],
): Promise<void> {
  await new TrustWatch(deps, state, report, sessions, tracks).run();
}

class TrustWatch {
  /** Decision ids acted on, withdrawn or whose marking failed in this run, and the bases they were posted under. */
  private readonly touched = new Set<string>();
  /** The session instances a note of this run already speaks of, or whose prompt it answered (`instanceKey`). */
  private readonly noted = new Set<string>();

  constructor(
    private readonly deps: TrustDeps,
    private readonly state: ClerkState,
    private readonly report: TrustReport,
    private readonly sessions: readonly SessionView[],
    private readonly tracks: readonly string[],
  ) {}

  private get dry(): boolean {
    return this.deps.dryRun === true;
  }

  private get now(): number {
    return this.deps.clock.now();
  }

  private act(line: string): void {
    this.report.actions.push(`${this.dry ? "would " : ""}${line}`);
  }

  private note(line: string): void {
    this.report.notes.push(line);
  }

  /** The runtime a session runs on, whatever its role is bound to now. */
  private runtimeOf(record: SessionView["record"]): RuntimeScreen {
    return (this.deps.screens ?? sessionScreen)(record);
  }

  /** The runtime a text about a decision's session names: Claude Code when the run's list has no such session. For texts only, never for a key. */
  private namedRuntime(trust: TrustTarget): RuntimeScreen {
    const record = this.instance(trust)?.record;
    return record === undefined ? DEFAULT_RUNTIME_SCREEN : this.runtimeOf(record);
  }

  /** Adds the action line of a press; on a dry run, of the one it would make. */
  private actPress(trust: TrustTarget, id: string): void {
    this.act(`press "${this.namedRuntime(trust).reader.trust.option}" in ${trust.session} (${id})`);
  }

  /** The run's view of exactly this session instance. */
  private instance(trust: Pick<TrustTarget, "session" | "startedAt">): SessionView | undefined {
    return this.sessions.find((s) => s.record.name === trust.session && s.record.startedAt === trust.startedAt);
  }

  async run(): Promise<void> {
    const inbox = this.deps.inbox;
    if (inbox === undefined) return;
    let decisions: Decision[];
    try {
      decisions = (await inbox.store.list()).filter(isTrustDecision);
    } catch (error) {
      this.note(`trust decisions could not be read (${(error as Error).message})`);
      decisions = [];
    }
    const valid: Decision[] = [];
    for (const decision of decisions) {
      if (decision.status === "withdrawn") continue;
      const trust = decision.posted.trust;
      if (trust === undefined || !idMatches(decision.posted.id, trustDecisionId(trust))) {
        this.note(`${decision.posted.id}: its id does not match the session it names; Klyro does not act on it`);
        continue;
      }
      valid.push(decision);
      // Never for a decision already acted on: a lost entry allows no retry.
      if (decision.acted === undefined) this.state.trust[decision.posted.id] ??= { at: this.now, session: trust.session, startedAt: trust.startedAt };
      // A lost entry of a don't-trust answer is rebuilt so its stop and hold still run. Never for `trust`: no key comes from a lost entry.
      else if (decision.acted.chosen === "dont-trust" && this.state.trust[decision.posted.id] === undefined) {
        const at = Date.parse(decision.acted.at);
        if (this.now - at <= SENT_RETENTION_MS) {
          // With that session instance gone, its steps may be done and its ticket reclaimed by a later worker: never act on it.
          const gone = this.instance(trust) === undefined ? { stopped: this.now, held: this.now } : {};
          this.state.trust[decision.posted.id] = { at, session: trust.session, startedAt: trust.startedAt, ...gone };
        }
      }
    }
    for (const entry of Object.values(this.state.trust)) {
      if (entry.left !== undefined) continue;
      if (this.instance(entry)?.state !== "needs-trust") entry.left = this.now;
    }
    for (const decision of valid) {
      const notes = this.report.notes.length;
      try {
        if (decision.acted !== undefined) await this.followUp(decision);
        else if (decision.status === "answered") await this.answered(decision);
        else await this.autoClose(decision);
      } catch (error) {
        this.note(`${decision.posted.id}: ${(error as Error).message}`);
      }
      const trust = decision.posted.trust;
      if (trust !== undefined && this.report.notes.length > notes) this.noted.add(instanceKey(trust.session, trust.startedAt));
    }
    await this.withdrawExpired(inbox);
    for (const session of this.sessions) {
      if (session.state !== "needs-trust") continue;
      try {
        await this.post(session);
      } catch (error) {
        this.note(`${session.record.name}: the trust question could not be posted (${(error as Error).message})`);
      }
    }
  }

  /** Withdraws each standing folder-trust approval past its `expiresAt`; never the owner's ask-each-time answer, which only they change. */
  private async withdrawExpired(inbox: NonNullable<TrustDeps["inbox"]>): Promise<void> {
    let approvals: Decision[];
    try {
      approvals = (await inbox.store.list()).filter(isRepoTrustDecision);
    } catch (error) {
      this.note(`standing folder-trust approvals could not be read (${(error as Error).message})`);
      return;
    }
    for (const decision of approvals) {
      const expiresAt = decision.posted.repoTrust?.expiresAt;
      if (decision.status === "withdrawn" || expiresAt === undefined || !(this.now >= Date.parse(expiresAt))) continue;
      if (decision.status === "answered" && decision.answer?.chosen === REPO_TRUST_ASK_EACH_TIME) continue;
      const id = decision.posted.id;
      const reason = expiryReason(expiresAt);
      if (this.dry) {
        this.act(`withdraw ${id}: ${reason}`);
        continue;
      }
      try {
        // keepDeclined: an ask-each-time answer given since the list was read stays.
        await inbox.store.withdraw(id, reason, { keepDeclined: true });
        this.act(`withdraw ${id}: ${reason}`);
      } catch (error) {
        this.note(`${id}: could not be withdrawn (${(error as Error).message})`);
      }
    }
  }

  private expected(trust: TrustTarget): TrustPromptTarget {
    return { folder: trust.folder, role: trust.role, startedAt: trust.startedAt };
  }

  private trustProblems(trust: TrustTarget): Promise<TrustProblem[]> {
    return this.deps.sessions.trustProblems(trust.session, this.expected(trust));
  }

  /** The Auto-close reason the run's list and these problems give, in order; undefined when none does. */
  private staleReason(trust: TrustTarget, problems: readonly TrustProblem[] | undefined): string | undefined {
    const listed = this.instance(trust);
    if (listed === undefined || listed.state === "exited" || listed.state === "gone") return REASON.ended;
    if (listed.state !== "needs-trust") return REASON.left;
    if (problems === undefined) return undefined;
    const has = (...checks: Array<TrustProblem["check"]>) => problems.some((p) => checks.includes(p.check));
    if (has("a")) return REASON.ended;
    if (has("c")) return REASON.left;
    if (has("b", "d")) return REASON.folder;
    if (has("e", "f")) return REASON.turn;
    return undefined;
  }

  private async withdraw(id: string, reason: string): Promise<void> {
    this.touched.add(id);
    if (this.dry) {
      this.act(`withdraw ${id}: ${reason}`);
      return;
    }
    try {
      await this.inbox().store.withdraw(id, reason);
      this.act(`withdraw ${id}: ${reason}`);
    } catch (error) {
      this.note(`${id}: could not be withdrawn (${(error as Error).message})`);
    }
  }

  private inbox(): NonNullable<TrustDeps["inbox"]> {
    const inbox = this.deps.inbox;
    if (inbox === undefined) throw new Error("no inbox");
    return inbox;
  }

  /** Withdraws an open decision, or an answered one not acted on, once it went stale. */
  private async autoClose(decision: Decision): Promise<void> {
    const id = decision.posted.id;
    const trust = decision.posted.trust as TrustTarget;
    const early = this.staleReason(trust, undefined);
    if (early !== undefined) return this.withdraw(id, early);
    const problems = await this.trustProblems(trust);
    const reason = this.staleReason(trust, problems);
    if (reason !== undefined) return this.withdraw(id, reason);
    if (decision.status === "answered") {
      // Read again: the owner may have signed it since.
      const again = await this.inbox().store.get(id);
      if (again.status === "answered" && again.acted === undefined && (await this.inbox().viewOf(again)).signature.state !== "signed") {
        return this.withdraw(id, REASON.unsigned);
      }
      return;
    }
    if (problems.some((p) => p.check === "g")) this.note(`${id}: ${cursorReason(this.namedRuntime(trust))}`);
  }

  /** Acts on an answered decision not yet acted on: only on a signed answer. */
  private async answered(decision: Decision): Promise<void> {
    const id = decision.posted.id;
    const trust = decision.posted.trust as TrustTarget;
    const view = await this.inbox().viewOf(decision);
    const chosen = decision.answer?.chosen;
    if (!view.settled || view.signature.state !== "signed" || chosen === undefined) {
      const why = view.signature.state === "invalid" ? view.signature.why : "no signature";
      this.note(`${id}: the answer is not signed (${why}); Klyro does not act on it`);
      return this.autoClose(decision);
    }
    if (chosen === "trust") {
      // Before the answer is marked acted on: with no session to press for, it is not used up.
      const record = this.instance(trust)?.record;
      if (record === undefined) return this.withdraw(id, REASON.ended);
      const problems = await this.trustProblems(trust);
      if (problems.length > 0) return this.withdraw(id, this.staleReason(trust, problems) ?? cursorReason(this.namedRuntime(trust)));
      const runtime = this.runtimeOf(record);
      const config = await blockingConfig(runtime, record);
      if (config.length > 0) return this.withdraw(id, `${runtime.runtimeName} would load ${config.join(", ")}`);
      if (this.dry) {
        this.touched.add(id);
        this.actPress(trust, id);
        return;
      }
      this.ensureEntry(id, trust);
      if (!(await this.markActed(id, "trust"))) return;
      return this.press(id, trust);
    }
    if (chosen === "dont-trust") {
      if (this.dry) {
        this.touched.add(id);
        this.act(`stop ${trust.session} (${id}: you chose not to trust its folder)`);
        if (trust.role === "worker" && decision.posted.ticket !== undefined) this.act(`hold ${decision.posted.ticket} (${id}: you chose not to trust its folder)`);
        return;
      }
      this.ensureEntry(id, trust);
      if (!(await this.markActed(id, "dont-trust"))) return;
      return this.dontTrust(decision);
    }
    this.note(`${id}: Klyro does not know the option "${chosen}"; it does nothing`);
  }

  private ensureEntry(id: string, trust: TrustTarget): void {
    this.state.trust[id] ??= { at: this.now, session: trust.session, startedAt: trust.startedAt };
  }

  /** Marks the decision acted on with `chosen`; false when that failed or the answer is now another one. */
  private async markActed(id: string, chosen: "trust" | "dont-trust"): Promise<boolean> {
    this.touched.add(id);
    let acted: Decision;
    try {
      acted = await this.inbox().store.acted(id, chosen);
    } catch (error) {
      this.note(`${id}: ${(error as Error).message}`);
      return false;
    }
    if (acted.acted?.chosen !== chosen) {
      this.note(`${id}: it is marked acted on with "${acted.acted?.chosen ?? "nothing"}", not "${chosen}"; Klyro does nothing`);
      return false;
    }
    // Pruning counts from the answer, as the rebuild of a lost entry does, so a finished entry is never rebuilt.
    const entry = this.state.trust[id];
    if (entry !== undefined) entry.at = Math.max(this.now, Date.parse(acted.acted.at) || 0);
    return true;
  }

  /**
   * Presses the prompt's trust option, and records at once that a key was
   * sent. It looks for project settings right before, since a branch may have
   * added some since the last look.
   */
  private async press(id: string, trust: TrustTarget): Promise<void> {
    const record = this.instance(trust)?.record;
    if (record === undefined) {
      this.note(`${id}: no key was sent, since ${REASON.ended}`);
      return;
    }
    const runtime = this.runtimeOf(record);
    const config = await blockingConfig(runtime, record);
    if (config.length > 0) {
      this.note(`${id}: no key was sent, since ${runtime.runtimeName} would load ${config.join(", ")}; answer the prompt in the session's window`);
      return;
    }
    if (this.dry) {
      this.actPress(trust, id);
      return;
    }
    let sent = false;
    try {
      await this.deps.sessions.answerTrust(trust.session, this.expected(trust));
      sent = true;
      this.actPress(trust, id);
      // The screen may still show the answered prompt, which is no reason to say that nobody is asked.
      this.noted.add(instanceKey(trust.session, trust.startedAt));
    } catch (error) {
      const message = (error as Error).message;
      // The cursor may be on the trust option, or the prompt answered, so never press again.
      if (error instanceof TrustKeySentError) sent = true;
      this.note(`${id}: the folder-trust prompt was not answered (${message})`);
    }
    const entry = this.state.trust[id];
    if (!sent || entry === undefined) return;
    entry.sent = this.now;
    await this.deps.state.write(this.state, this.now);
  }

  /** A decision already acted on: a retry within the window, or the don't-trust steps still to do. */
  private async followUp(decision: Decision): Promise<void> {
    const id = decision.posted.id;
    const trust = decision.posted.trust as TrustTarget;
    const acted = decision.acted;
    if (acted === undefined) return;
    if (acted.chosen === "dont-trust") return this.dontTrust(decision);
    if (acted.chosen !== "trust" || !this.retryAllowed(id, acted.at)) return;
    if ((await this.trustProblems(trust)).length > 0) return;
    this.touched.add(id);
    return this.press(id, trust);
  }

  /** One retry per answer: no key sent yet, the session never left the prompt, and within TRUST_RETRY_MS of `acted`. */
  private retryAllowed(id: string, actedAt: string): boolean {
    const entry = this.state.trust[id];
    return entry !== undefined && entry.sent === undefined && entry.left === undefined && this.now - Date.parse(actedAt) <= TRUST_RETRY_MS;
  }

  /** Stops the session and holds its ticket; each step is retried on later runs until done. */
  private async dontTrust(decision: Decision): Promise<void> {
    const id = decision.posted.id;
    const trust = decision.posted.trust as TrustTarget;
    const entry = this.state.trust[id];
    if (entry === undefined) return;
    this.touched.add(id);
    const why = `${id}: you chose not to trust its folder`;
    if (entry.stopped === undefined) {
      if (this.instance(trust) === undefined) entry.stopped = this.now;
      else if (this.dry) this.act(`stop ${trust.session} (${why})`);
      else {
        try {
          await this.deps.sessions.stop(trust.session, { keepWorktree: true });
          entry.stopped = this.now;
          this.act(`stop ${trust.session} (${why})`);
        } catch (error) {
          this.note(`${trust.session}: could not be stopped (${(error as Error).message}); tried again next run`);
        }
      }
    }
    if (entry.held === undefined) {
      const ticket = decision.posted.ticket;
      // Nothing restarts a manager, and it has no ticket to hold.
      if (trust.role === "manager" || ticket === undefined) entry.held = this.now;
      else if (this.dry) this.act(`hold ${ticket} (${why})`);
      else {
        try {
          await this.deps.tracks.setStatus(parseTicketRef(ticket), "held", { from: ["working"] });
          entry.held = this.now;
          this.act(`hold ${ticket} (${why})`);
        } catch (error) {
          // No longer working: someone moved it already.
          if (error instanceof StatusConflictError) entry.held = this.now;
          else this.note(`${ticket}: could not be held (${(error as Error).message}); tried again next run`);
        }
      }
    }
  }

  /** The registered track a session belongs to, as the registry spells it; undefined when none. */
  private trackOf(session: SessionView): string | undefined {
    const record = session.record;
    const registered = (name: string | undefined) => (name === undefined ? undefined : this.tracks.find((t) => t.toLowerCase() === name.toLowerCase()));
    if (record.role === "manager") return registered(record.ref);
    const info = this.state.tickets[record.ref.toLowerCase()];
    if (info?.closed === true) return undefined;
    return registered(info?.track ?? record.track);
  }

  /**
   * Presses the trust option for a worker at the prompt under the owner's
   * standing approval for its repository, or because `gates.folderTrust`
   * lists it, when every per-folder check passes.
   * True when it handled the session; a `NotUsed` sends it on to a per-folder question.
   */
  private async standing(session: SessionView, trust: TrustTarget, track: string): Promise<true | NotUsed> {
    const use = await this.standingUse(session, trust);
    if (!("source" in use)) return use;
    const checked = await standingProblem(this.deps.stateDir, this.state, use);
    if (!("real" in checked)) return notCovered(use, checked);
    if (this.dry) {
      this.actStandingPress(use);
      return true;
    }
    if (use.source.kind === "gate") return this.underGate(use, track, checked.real);
    const { approval } = use.source;
    const pressed = await this.pressStanding(use, checked.real);
    if ("config" in pressed) return notCovered(use, pressed);
    if (!pressed.sent) return this.recordStandingFailure(use, approval, pressed.message);
    await this.recordStandingPress(use, approval, pressed.message);
    await this.reportStandingUse(use, approval, track, pressed.message);
    return true;
  }

  /**
   * One try under `gates.folderTrust`, its record saved before the key: the
   * trust entry and the `gate-skipped` event in one write, so no use goes
   * unrecorded and no later run presses again. True when it handled the
   * session; a `NotUsed` sends it on to a per-folder question.
   */
  private async underGate(use: StandingUse, track: string, real: string): Promise<true | NotUsed> {
    const { record, key, entry } = use;
    const ticket = formatTicketRef(use.ticket);
    const detail = folderTrustDetail({ session: record.name, folder: use.folder, ticket, repo: use.repo, runtime: use.runtime });
    const item = { track, event: { type: "gate-skipped", ticket, session: record.name, detail } satisfies NewEvent };
    this.state.trust[key] = { at: this.now, session: record.name, startedAt: record.startedAt, sent: this.now, standing: FOLDER_TRUST_GATE };
    this.state.outbox.push(item);
    try {
      await this.deps.state.write(this.state, this.now);
    } catch (error) {
      if (entry === undefined) delete this.state.trust[key];
      else this.state.trust[key] = entry;
      this.state.outbox = this.state.outbox.filter((queued) => queued !== item);
      return { why: `${standingHow(use)} was not used, since its record could not be saved (${(error as Error).message})` };
    }
    const pressed = await this.pressStanding(use, real);
    if ("config" in pressed) return notCovered(use, pressed);
    if (pressed.message === "") this.actStandingPress(use);
    else this.note(`${record.name}: ${standingHow(use)}: the prompt may not be answered (${pressed.message}); the next clerk run asks you if it is still open`);
    return true;
  }

  /**
   * What may cover this worker session, or a `NotUsed` when nothing does or it
   * was already pressed under. Its `why` is there when an active approval does
   * not cover the worker's runtime, or when `gates.folderTrust` lists the
   * repository but the state of its standing approval keeps the clerk asking.
   */
  private async standingUse(session: SessionView, trust: TrustTarget): Promise<StandingUse | NotUsed> {
    const record = session.record;
    let ticket: TicketRef;
    try {
      ticket = parseTicketRef(record.ref);
    } catch {
      return {};
    }
    const repo = ticketRepoKey(ticket);
    const runtime = this.runtimeOf(record);
    const approval = await standingApproval(this.inbox(), repo, this.now);
    const listed = this.deps.gates?.folderTrust ?? [];
    const source = folderTrustSource(listed, repo, approval, runtime.kind);
    if (source === undefined) {
      if (approval.state === "active") return { why: `the standing approval ${approval.id} for ${repo} does not cover workers on ${runtime.runtimeName}` };
      if (approval.state === "none" || !listed.includes(repo) || !isFolderTrustKind(runtime.kind)) return {};
      const state = approval.state === "revoked" ? `revoked (${safeText(approval.reason)})` : approval.state;
      return { why: `${FOLDER_TRUST_GATE} lists ${repo}, but its standing approval ${approval.id} is ${state}` };
    }
    const key = `standing-${trustDecisionId(trust)}`;
    const entry = this.state.trust[key];
    // At most one standing press per session instance and folder.
    if (entry?.sent !== undefined) return {};
    return { record, runtime, folder: trust.folder, ticket, repo, source, key, entry };
  }

  /** Adds the action line of a press under the approval or the list; on a dry run, of the one it would make. */
  private actStandingPress(use: StandingUse): void {
    this.act(`press "${use.runtime.reader.trust.option}" in ${use.record.name} (${standingHow(use)})`);
  }

  /**
   * Checks the project settings files once more, then presses: no other await
   * between them, since a branch may have added project settings since.
   * `sent` is true when a key went out (success, or a `TrustKeySentError`).
   */
  private async pressStanding(use: StandingUse, real: string): Promise<{ readonly config: string[] } | { readonly sent: boolean; readonly message: string }> {
    const config = await standingConfig(use, real);
    if (config.length > 0) return { config };
    try {
      await this.deps.sessions.answerTrust(use.record.name, { folder: use.folder, role: "worker", startedAt: use.record.startedAt });
      return { sent: true, message: "" };
    } catch (error) {
      const message = (error as Error).message;
      return { sent: error instanceof TrustKeySentError, message };
    }
  }

  /** An error before any key: one more try on the next run, then a per-folder question. True when the next run tries again. */
  private async recordStandingFailure(use: StandingUse, approval: ActiveApproval, message: string): Promise<true | NotUsed> {
    const { record } = use;
    if (use.entry?.standingFailed !== undefined) {
      return { why: `the standing approval ${approval.id} was not used again (${message})` };
    }
    this.state.trust[use.key] = { at: this.now, session: record.name, startedAt: record.startedAt, standing: approval.id, standingFailed: this.now };
    await this.deps.state.write(this.state, this.now);
    this.note(`${record.name}: the standing approval ${approval.id} was not used (${message})`);
    return true;
  }

  /** Records at once that a key was sent under the approval, so no second standing press follows. */
  private async recordStandingPress(use: StandingUse, approval: ActiveApproval, message: string): Promise<void> {
    const { record } = use;
    this.state.trust[use.key] = { at: this.now, session: record.name, startedAt: record.startedAt, sent: this.now, standing: approval.id };
    await this.deps.state.write(this.state, this.now);
    if (message === "") this.actStandingPress(use);
    else this.note(`${record.name}: the folder-trust prompt was not answered (${message})`);
  }

  /** Appends one `repo-trust-used` event to the worker's track; a failed append is a note, and the press stands. */
  private async reportStandingUse(use: StandingUse, approval: ActiveApproval, track: string, message: string): Promise<void> {
    const { record, folder, repo } = use;
    const ref = formatTicketRef(use.ticket);
    const under = `under the owner's standing approval ${approval.id} for ${repo} (until ${approval.expiresAt})`;
    const on = onRuntime(use.runtime);
    const revoke = `the owner revokes it with \`klyro repo-trust revoke ${repo}\``;
    const detail =
      message === ""
        ? `${record.name}: the clerk trusted \`${folder}\`${on} for ${ref} ${under}. Nothing to do; ${revoke}.`
        : `${record.name}: the clerk sent a key at the folder-trust prompt${on} for \`${folder}\` for ${ref} ${under}, but the prompt may still be open (${message}); the next clerk run asks the owner for this folder. Nothing to do; ${revoke}.`;
    try {
      await this.deps.events.append(parseTicketRef(track), [{ type: "repo-trust-used", ticket: ref, session: record.name, detail }]);
    } catch (error) {
      this.note(`${track}: the repo-trust-used event could not be written (${(error as Error).message})`);
    }
  }

  /** Adds a note about a session at the prompt, unless one of this run already speaks of it. */
  private noteOnce(record: SessionView["record"], line: string): void {
    const key = instanceKey(record.name, record.startedAt);
    if (this.noted.has(key)) return;
    this.noted.add(key);
    this.note(line);
  }

  /** Says why a session at the prompt gets no question; nothing when it ended or left the prompt meanwhile. */
  private noteUnasked(record: SessionView["record"], problems: readonly TrustProblem[]): void {
    const [first] = problems;
    if (first === undefined || problems.some(({ check }) => check === "a" || check === "c")) return;
    this.noteOnce(record, `${record.name}: Klyro asks no question about its folder-trust prompt: ${safeText(first.text)}`);
  }

  /** Posts one trust decision for a worker or manager at the real prompt, unless one already asks or was answered. */
  private async post(session: SessionView): Promise<void> {
    const record = session.record;
    if (record.role !== "worker" && record.role !== "manager") return;
    const role = record.role;
    const track = this.trackOf(session);
    if (track === undefined) return;
    if (role === "worker" && record.worktree === undefined) return;
    const candidates = [record.cwd];
    const real = await realpath(record.cwd).catch(() => undefined);
    if (real !== undefined && real !== record.cwd) candidates.push(real);
    let folder: string | undefined;
    // After the loop, those of the folder's real path.
    let problems: readonly TrustProblem[] = [];
    for (const candidate of candidates) {
      problems = await this.deps.sessions.trustProblems(record.name, { folder: candidate, role, startedAt: record.startedAt });
      if (problems.length === 0) {
        folder = candidate;
        break;
      }
    }
    if (folder === undefined) return this.noteUnasked(record, problems);
    const runtime = this.runtimeOf(record);
    const trust: TrustTarget = { session: record.name, role, folder, startedAt: record.startedAt };
    const base = trustDecisionId(trust);
    const inbox = this.inbox();
    const latest = await inbox.store.latest(base);
    // A decision acted on or withdrawn in this run waits for the next one.
    if (latest !== undefined && this.touched.has(latest.posted.id)) return;
    // Only for a session instance and folder never asked about: no session is pressed twice.
    const standing = role === "worker" && latest === undefined ? await this.standing(session, trust, track) : {};
    if (standing === true) return;
    if (latest !== undefined && latest.status !== "withdrawn") {
      if (latest.acted === undefined) return;
      if (latest.acted.chosen !== "trust" || this.retryAllowed(latest.posted.id, latest.acted.at)) return;
    }
    // Any earlier decision under base is settled (withdrawn or acted on): `fresh` makes the store take the next
    // free id. Without it, an acted `base` before a withdrawn `base-2` would come back unchanged, and nobody asks.
    const fresh = latest !== undefined;
    const { why, config: found } = standing;
    const blocking = found ?? (await blockingConfig(runtime, record));
    if (blocking.length > 0) {
      this.noteOnce(record, `${record.name}: ${why === undefined ? "" : `${why}; `}Klyro asks no question about its folder-trust prompt, since ${runtime.runtimeName} would load ${blocking.join(", ")}; answer the prompt in the session's window`);
      return;
    }
    if (why !== undefined) this.note(`${record.name}: ${why}; asking you`);
    const config = codexTrustRules(runtime) ? [] : await projectConfigIn(folder, runtime.reader.trust.projectConfig);
    const content = trustQuestion(trust, track, record, this.deps.stateDir, { runtime, id: base, config });
    if (content.question.length > QUESTION_MAX) return;
    if (this.dry) {
      this.act(`ask in the inbox whether to trust ${folder} for ${record.name}`);
      return;
    }
    const { decision, created } = await inbox.post(content, fresh ? { clerk: true, fresh: true } : { clerk: true });
    if (decision.acted === undefined) this.ensureEntry(decision.posted.id, trust);
    if (!created) return;
    this.act(`ask in the inbox whether to trust ${folder} for ${record.name}`);
  }
}

/** One start of a session: a restart keeps the name and gets a new `startedAt`. */
function instanceKey(session: string, startedAt: string): string {
  return `${session}\0${startedAt}`;
}

/** One worker session the owner's active standing approval, or `gates.folderTrust`, may cover. */
interface StandingUse {
  readonly record: SessionView["record"];
  readonly runtime: RuntimeScreen;
  readonly folder: string;
  readonly ticket: TicketRef;
  /** `owner/repo`, lowercased. */
  readonly repo: string;
  readonly source: FolderTrustSource;
  /** The clerk.json trust key, `standing-<trust id>`. */
  readonly key: string;
  readonly entry: ClerkState["trust"][string] | undefined;
}

/** Neither the approval nor the list answered the prompt, so the owner is asked for the folder. */
interface NotUsed {
  /** What the run's note about it says; unset, there is nothing to say. */
  readonly why?: string;
  /** Project settings files that keep Klyro from asking too (`blockingConfig`), each with where it is. */
  readonly config?: readonly string[];
}

/** Why a folder check failed: project settings files, or another reason. */
type FolderProblem = { readonly reason: string } | { readonly config: readonly string[] };

/** How an action names what it pressed under. */
function standingHow(use: Pick<StandingUse, "source" | "repo">): string {
  return `${use.source.kind === "approval" ? `standing approval ${use.source.approval.id}` : FOLDER_TRUST_GATE} for ${use.repo}`;
}

/** The approval or the list does not cover the folder. On Claude Code the owner is asked whatever files it holds; on another runtime they answer in the window. */
function notCovered(use: StandingUse, problem: FolderProblem): NotUsed {
  const source = use.source.kind === "approval" ? `the ${standingHow(use)}` : standingHow(use);
  const why = `${source} does not cover ${use.folder}`;
  if ("reason" in problem) return { why: `${why}: ${problem.reason}` };
  return codexTrustRules(use.runtime) ? { why, config: problem.config } : { why: `${why}: it holds ${problem.config.join(", ")}` };
}

/** The project settings files that keep the clerk from trusting a worker's folder: on Claude Code those in `real`, on another runtime those `blockingConfig` finds. */
function standingConfig(use: Pick<StandingUse, "record" | "runtime">, real: string): Promise<string[]> {
  return codexTrustRules(use.runtime) ? blockingConfig(use.runtime, use.record) : projectConfigIn(real, use.runtime.reader.trust.projectConfig);
}

/**
 * Why the clone in a session's record is not Klyro's own for `repo`, or
 * undefined when it is: exactly `<state>/repos/<owner>/<repo>`, with no link
 * below the state folder. Codex saves the trust for the clone's root.
 */
async function cloneProblem(stateDir: string, repoDir: string, repo: string): Promise<string | undefined> {
  const below = ["repos", ...repo.split("/")];
  const expected = join(stateDir, ...below);
  if (repoDir !== expected) return `its clone ${repoDir} is not ${expected}`;
  try {
    const wanted = join(await realpath(stateDir), ...below);
    const real = await realpath(repoDir);
    return real === wanted ? undefined : `its clone's real path ${real} is not ${wanted}`;
  } catch {
    return `its clone ${repoDir} cannot be resolved`;
  }
}

/** The check that failed when neither a standing approval nor the list covers the folder, or `{ real }`, its real path, when it does. */
async function standingProblem(
  stateDir: string,
  state: ClerkState,
  use: Pick<StandingUse, "record" | "runtime" | "folder" | "ticket" | "repo">,
): Promise<FolderProblem | { readonly real: string }> {
  const { record, folder, ticket } = use;
  const ref = formatTicketRef(ticket);
  const info = state.tickets[ticketIdentity(ticket)];
  if (info === undefined || info.closed || info.status !== "working") return { reason: "its ticket is not working" };
  const expected = worktreePathIn(stateDir, ticket);
  if (record.worktree === undefined || record.worktree.path !== expected || record.cwd !== expected) return { reason: `it is not Klyro's worktree for ${ref}` };
  // The worktree is `<state>/worktrees/<parent...>/<leaf>`: the leaf is the ticket's own folder.
  const segments = ticketPathSegments(ticket);
  const leaf = segments.at(-1) ?? "";
  const parent = segments.slice(0, -1);
  let real: string;
  let root: string;
  try {
    root = join(await realpath(stateDir), "worktrees", ...parent);
    real = await realpath(folder);
    const realExpected = await realpath(expected);
    const realRoot = await realpath(join(stateDir, "worktrees", ...parent));
    if (real !== realExpected || realRoot !== root || relative(root, real) !== leaf) {
      return { reason: `its real path ${real} is not ${root}/${leaf}` };
    }
  } catch {
    return { reason: `its real path ${folder} is not ${join(stateDir, "worktrees", ...parent)}/${leaf}` };
  }
  if (codexTrustRules(use.runtime)) {
    const reason = await cloneProblem(stateDir, record.worktree.repoDir, use.repo);
    if (reason !== undefined) return { reason };
  }
  const config = await standingConfig(use, real);
  return config.length > 0 ? { config } : { real };
}

/** What a trust question is built from besides its session. */
export interface TrustQuestionOptions {
  /** The session's own runtime: the question names its option and its files. */
  readonly runtime: RuntimeScreen;
  /** The decision's id; unset, `trustDecisionId`'s. */
  readonly id?: string;
  /** The project settings the folder has, by name; unset, none. */
  readonly config?: readonly string[];
}

/** The trust decision the clerk posts for one session, with every text the owner reads. */
export function trustQuestion(
  trust: TrustTarget,
  track: string,
  record: SessionView["record"],
  stateDir: string,
  { runtime, id = trustDecisionId(trust), config = [] }: TrustQuestionOptions,
) {
  const { folder } = trust;
  const { runtimeName } = runtime;
  const { option } = runtime.reader.trust;
  const clone = `the clone ${relative(stateDir, record.worktree?.repoDir ?? "")}`;
  const names = projectConfigNames(runtime);
  const session = record.name;
  const worker = trust.role === "worker";
  const ticket = record.ref;
  const screen = { fact: `The screen shows ${runtimeName}'s folder-trust prompt for \`${folder}\`.`, source: `klyro session peek ${session}` };
  const own = worker
    ? {
        fact: `\`${folder}\` is Klyro's worktree for ${ticket} on branch ${record.worktree?.branch ?? ""}, from ${clone}.`,
        source: "Klyro's session record (sessions.json)",
      }
    : { fact: `\`${folder}\` is Klyro's manager folder for ${track} under the state directory.`, source: "Klyro's session record (sessions.json)" };
  const otherRuntime = runtime.kind !== "claude-code";
  const none =
    otherRuntime && worker
      ? { fact: `Neither \`${folder}\` nor ${clone} has ${names}.`, source: `files in ${folder} and in ${clone}` }
      : { fact: `\`${folder}\` has no ${names}.`, source: `files in ${folder}` };
  const kept = {
    fact: `${runtimeName} keeps the trust in this session's own settings, for the path of ${worker ? clone : "this folder"}, until the session starts again.`,
    source: `docs/runtimes/${runtime.kind}.md`,
  };
  return {
    id,
    track,
    ...(worker ? { ticket } : {}),
    session: "clerk",
    kind: "approval",
    askFirst: "trust-folder",
    trust,
    question: worker ? `Trust \`${folder}\` for worker ${ticket}?` : `Trust \`${folder}\` for the manager of ${track}?`,
    why: `${runtimeName} stopped \`${session}\` at its folder-trust prompt; it does nothing until the folder is trusted, and only you decide that.`,
    evidence: [
      screen,
      own,
      config.length > 0
        ? { fact: `Trusting \`${folder}\` lets ${runtimeName} load its project settings: ${config.join(", ")}.`, source: `files in ${folder}` }
        : none,
      ...(otherRuntime ? [kept] : []),
    ],
    options: [
      {
        id: "trust",
        label: "Trust this folder",
        effect: `Klyro's clerk checks the prompt again and presses "${option}" in ${session}; ${runtimeName} may then load this folder's project settings and hooks.`,
        example: worker ? `The worker starts on ${ticket} within a few minutes.` : `The manager of ${track} starts within a few minutes.`,
      },
      {
        id: "dont-trust",
        label: "Don't trust it",
        effect: worker
          ? `Klyro's clerk stops ${session}, keeps its worktree, and moves ${ticket} from working to held.`
          : `Klyro's clerk stops ${session}; nothing starts it again until you do.`,
        example: worker
          ? `${ticket} shows as held until you set it back to ready.`
          : `You look at the folder, then start the manager again with klyro session start manager ${track}.`,
      },
    ],
    recommended: "trust",
    recommendedBecause: worker
      ? "It is the worktree Klyro made for this ticket from its own clone."
      : "It is Klyro's own manager folder under the state directory; it holds no repository code.",
    meanwhile: "The session waits at the prompt and keeps its slot.",
  };
}
