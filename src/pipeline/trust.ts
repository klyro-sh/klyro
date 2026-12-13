import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Clock } from "../clock.js";
import type { Inbox } from "../decisions/inbox.js";
import { type Decision, isTrustDecision, type TrustTarget } from "../decisions/model.js";
import { StatusConflictError } from "../github/issues.js";
import { CURSOR_MOVED, type SessionService, type SessionView, type TrustProblem, type TrustPromptTarget } from "../sessions/service.js";
import { parseIssueRef } from "../tickets/ref.js";
import type { TrackService } from "../tracks/service.js";
import { isNotFound } from "../fsutil.js";
import { type ClerkState, type ClerkStateStore, SENT_RETENTION_MS } from "./state.js";

/** Project config Claude Code may load from a trusted folder, in the order the question names them. */
const PROJECT_CONFIG = [".claude/settings.json", ".claude/settings.local.json", ".mcp.json"] as const;

/** Which of PROJECT_CONFIG exist under `folder`: lstat only, never read; an error other than not-found counts as present. */
export async function projectConfigIn(folder: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of PROJECT_CONFIG) {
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
  readonly stateDir: string;
  readonly clock: Clock;
  readonly dryRun?: boolean;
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
  cursor: 'the cursor is not on "No, exit"',
} as const;

/**
 * Asks the owner, through a trust decision in the inbox, whether to trust the
 * folder of a worker or manager stopped at Claude Code's folder-trust prompt;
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
      try {
        if (decision.acted !== undefined) await this.followUp(decision);
        else if (decision.status === "answered") await this.answered(decision);
        else await this.autoClose(decision);
      } catch (error) {
        this.note(`${decision.posted.id}: ${(error as Error).message}`);
      }
    }
    for (const session of this.sessions) {
      if (session.state !== "needs-trust") continue;
      try {
        await this.post(session);
      } catch (error) {
        this.note(`${session.record.name}: the trust question could not be posted (${(error as Error).message})`);
      }
    }
  }

  private expected(trust: TrustTarget): TrustPromptTarget {
    return { folder: trust.folder, role: trust.role, startedAt: trust.startedAt };
  }

  private trustProblems(trust: TrustTarget): Promise<TrustProblem[]> {
    return this.deps.sessions.trustProblems(trust.session, this.expected(trust), "no");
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
    if (problems.some((p) => p.check === "g")) this.note(`${id}: the cursor is not on "No, exit"`);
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
      const problems = await this.trustProblems(trust);
      if (problems.length > 0) return this.withdraw(id, this.staleReason(trust, problems) ?? REASON.cursor);
      if (this.dry) {
        this.touched.add(id);
        this.act(`press "Yes, I trust this folder" in ${trust.session} (${id})`);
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

  /** Presses the prompt's trust option, and records at once that a key was sent. */
  private async press(id: string, trust: TrustTarget): Promise<void> {
    let sent = false;
    try {
      await this.deps.sessions.answerTrust(trust.session, this.expected(trust));
      sent = true;
      this.act(`press "Yes, I trust this folder" in ${trust.session} (${id})`);
    } catch (error) {
      const message = (error as Error).message;
      // A Down was sent: the cursor may be on the trust option, so never press again.
      if (message.includes(CURSOR_MOVED)) sent = true;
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
    if (this.dry) {
      this.act(`press "Yes, I trust this folder" in ${trust.session} (${id})`);
      return;
    }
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
          await this.deps.tracks.setStatus(parseIssueRef(ticket), "held", { from: ["working"] });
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
    for (const candidate of candidates) {
      const problems = await this.deps.sessions.trustProblems(record.name, { folder: candidate, role, startedAt: record.startedAt }, "no");
      if (problems.length === 0) {
        folder = candidate;
        break;
      }
    }
    if (folder === undefined) return;
    const trust: TrustTarget = { session: record.name, role, folder, startedAt: record.startedAt };
    const base = trustDecisionId(trust);
    const inbox = this.inbox();
    const latest = await inbox.store.latest(base);
    // A decision acted on or withdrawn in this run waits for the next one.
    if (latest !== undefined && this.touched.has(latest.posted.id)) return;
    if (latest !== undefined && latest.status !== "withdrawn") {
      if (latest.acted === undefined) return;
      if (latest.acted.chosen !== "trust" || this.retryAllowed(latest.posted.id, latest.acted.at)) return;
    }
    // Any earlier decision under base is settled (withdrawn or acted on): `fresh` makes the store take the next
    // free id. Without it, an acted `base` before a withdrawn `base-2` would come back unchanged, and nobody asks.
    const fresh = latest !== undefined;
    const content = trustQuestion(trust, track, record, this.deps.stateDir, base, await projectConfigIn(folder));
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

/** The trust decision the clerk posts for one session, with every text the owner reads. */
export function trustQuestion(trust: TrustTarget, track: string, record: SessionView["record"], stateDir: string, id = trustDecisionId(trust), config: readonly string[] = []) {
  const { folder } = trust;
  const session = record.name;
  const worker = trust.role === "worker";
  const ticket = record.ref;
  const screen = { fact: `The screen shows Claude Code's folder-trust prompt for \`${folder}\`.`, source: `klyro session peek ${session}` };
  const own = worker
    ? {
        fact: `\`${folder}\` is Klyro's worktree for ${ticket} on branch ${record.worktree?.branch ?? ""}, from the clone ${relative(stateDir, record.worktree?.repoDir ?? "")}.`,
        source: "Klyro's session record (sessions.json)",
      }
    : { fact: `\`${folder}\` is Klyro's manager folder for ${track} under the state directory.`, source: "Klyro's session record (sessions.json)" };
  return {
    id,
    track,
    ...(worker ? { ticket } : {}),
    session: "clerk",
    kind: "approval",
    askFirst: "trust-folder",
    trust,
    question: worker ? `Trust \`${folder}\` for worker ${ticket}?` : `Trust \`${folder}\` for the manager of ${track}?`,
    why: `Claude Code stopped \`${session}\` at its folder-trust prompt; it does nothing until the folder is trusted, and only you decide that.`,
    evidence: [
      screen,
      own,
      config.length > 0
        ? { fact: `Trusting \`${folder}\` lets Claude Code load its project settings: ${config.join(", ")}.`, source: `files in ${folder}` }
        : { fact: `\`${folder}\` has no .claude/settings.json, .claude/settings.local.json or .mcp.json.`, source: `files in ${folder}` },
    ],
    options: [
      {
        id: "trust",
        label: "Trust this folder",
        effect: `Klyro's clerk checks the prompt again and presses "Yes, I trust this folder" in ${session}; Claude Code may then load this folder's project settings and hooks.`,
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
