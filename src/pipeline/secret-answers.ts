import type { Clock } from "../clock.js";
import type { Inbox } from "../decisions/inbox.js";
import { type Decision, SECRET_ADDED, unactedSecretAnswer } from "../decisions/model.js";
import type { NewEvent } from "../events/bus.js";
import { LockTimeoutError } from "../lock.js";
import { formatTicketRef, parseTicketRef, type TicketRef } from "../refs.js";
import type { SessionRestore } from "../sessions/restore.js";
import { egressFileHas, type ReadySources, repoOf, secretReadiness } from "../sessions/secret-readiness.js";
import type { IdleHold, ResumeOutcome, SessionService, SessionState, SessionView } from "../sessions/service.js";
import { errorReason } from "./errors.js";
import type { ClerkState } from "./state.js";
import { isOver } from "./ticket-wait.js";

/**
 * What the clerk does once the owner answered `added` to a worker's request
 * for a secret (SPEC.md "Asking for a secret"): it restarts the idle worker
 * with its conversation, so that its session gets the placeholder. A worker
 * that works, or has text typed in its prompt, is never stopped for it. Names
 * and hosts only: no value is read here.
 */

/** Starts the `sent` key of an answer whose restart failed: `secret-restart-failed:<decision id>:<time of the answer>`. Klyro does not try again while it stands. */
export const SECRET_RESTART_FAILED_KEY = "secret-restart-failed:";

const failedKey = ({ posted, answer }: Decision): string => `${SECRET_RESTART_FAILED_KEY}${posted.id}:${answer?.at ?? ""}`;

/** Whether the owner added the secret of this request and the clerk still has to act on it: it did not yet, and no restart for it failed. */
export function awaitsSecretRestart(decision: Decision | undefined, sent: ClerkState["sent"]): boolean {
  return decision !== undefined && unactedSecretAnswer(decision) && sent[failedKey(decision)] === undefined;
}

export interface SecretAnswerDeps {
  readonly inbox: Pick<Inbox, "viewOf" | "store">;
  readonly restorer: Pick<SessionRestore, "resumeStart">;
  readonly sessions: Pick<SessionService, "send" | "restart" | "idleHold">;
  readonly secrets: ReadySources;
  readonly stateDir: string;
  readonly clock: Clock;
  readonly dryRun?: boolean | undefined;
}

/** What the clerk's run knows when the step starts. */
export interface SecretAnswerRun {
  readonly state: ClerkState;
  readonly report: { readonly actions: string[]; readonly notes: string[] };
  /** When the run listed its sessions: a later answer waits for the next run. */
  readonly listedAt: number;
  /** The sessions the run has not stopped. */
  readonly sessions: readonly SessionView[];
  /** Live sessions into which nothing may be typed: their canary has not passed. */
  readonly unproven: ReadonlySet<string>;
  /** Sessions the run told to carry on after a sign-in. */
  readonly resumed: ReadonlySet<string>;
  /** The registered tracks, and those of them that are not paused, as lowercase refs. */
  readonly tracks: ReadonlySet<string>;
  readonly active: ReadonlySet<string>;
  /** The tickets this run read, by lowercase ref. */
  readonly tickets: ReadonlyMap<string, { readonly status: string; readonly closed: boolean }>;
  /** How long an idle worker that cannot be interrupted is waited for before its manager hears of it. */
  readonly waitMs: number;
  /** Writes the clerk's state at once. */
  readonly save: () => Promise<void>;
}

export interface SecretAnswers {
  /** Idle workers whose ticket has an answer the clerk still acts on: the session watch does nothing to them in this run. */
  readonly quiet: ReadonlySet<string>;
  /** Workers this step told or restarted: the stall watchdog does nothing to them in this run. */
  readonly served: ReadonlySet<string>;
}

const LIVE: ReadonlySet<SessionState> = new Set(["running", "needs-trust", "needs-attention"]);

/** What keeps an idle worker from a restart, for its manager, when it lasts. Every other hold is waited out in silence. */
const LASTING: Partial<Record<IdleHold, string>> = {
  "background-shell": "a background shell of it still runs",
  "shells-unreadable": "its background shells could not be counted",
  menu: "its input box shows a menu",
  "no-input-box": "no input box is on its screen",
  "typed-text": "text is typed in its input box and not sent",
  "screen-unreadable": "its screen could not be read",
};

/** One answer `added`, with what it is about. */
interface Answer {
  readonly decision: Decision;
  readonly id: string;
  readonly at: number;
  readonly track: TicketRef;
  readonly ticket: TicketRef;
  readonly secret: string;
  readonly host: string;
}

function answerOf(decision: Decision): Answer | undefined {
  const { id, track, ticket, secretRequest } = decision.posted;
  if (ticket === undefined || secretRequest === undefined || decision.answer === undefined) return undefined;
  return { decision, id, at: Date.parse(decision.answer.at), track: parseTicketRef(track), ticket: parseTicketRef(ticket), ...secretRequest };
}

const refKey = (ref: TicketRef): string => formatTicketRef(ref).toLowerCase();
const named = (answers: readonly Answer[]): string => answers.map(({ secret, host }) => `${secret} for ${host}`).join(" and ");

/** The line for a session that has the secrets already. */
const hasItLine = (answers: readonly Answer[]): string =>
  `Klyro: the owner added the secret ${named(answers)}, and this session has it. Run klyro worker secrets to see how to use it, then carry on.`;

/** The first message after the restart. */
const restartedPrompt = (answers: readonly Answer[]): string =>
  `Klyro: the owner added the secret ${named(answers)}, so Klyro restarted this session with its conversation, and it has the secret now. Processes you started before are gone. Run klyro worker secrets to see how to use it, then carry on where you stopped, and check what already ran before you repeat it.`;

/** Acts on each answer `added` that is due. Reads the decisions once, and each again right before it acts on it. */
export async function actOnSecretAnswers(deps: SecretAnswerDeps, run: SecretAnswerRun): Promise<SecretAnswers> {
  return new SecretAnswerStep(deps, run).run();
}

class SecretAnswerStep {
  private readonly quiet = new Set<string>();
  private readonly served = new Set<string>();

  constructor(
    private readonly deps: SecretAnswerDeps,
    private readonly given: SecretAnswerRun,
  ) {}

  async run(): Promise<SecretAnswers> {
    const { state, tracks, listedAt } = this.given;
    const result = { quiet: this.quiet, served: this.served };
    let unacted: Decision[];
    try {
      unacted = (await this.deps.inbox.store.list({ status: "answered" })).filter(unactedSecretAnswer);
      await this.dropOldKeys(unacted);
    } catch (error) {
      this.note(`the requests for a secret could not be read (${errorReason(error)}); tried again next run`);
      return result;
    }
    const byTicket = new Map<string, { due: Answer[]; failed: Answer[] }>();
    for (const decision of unacted) {
      const answer = answerOf(decision);
      if (answer === undefined || !tracks.has(refKey(answer.track))) continue;
      const key = refKey(answer.ticket);
      const waits = awaitsSecretRestart(decision, state.sent);
      if (waits) for (const { record, activity } of this.workersOf(key)) if (activity?.state === "idle") this.quiet.add(record.name);
      if (answer.at > listedAt || !(await this.settled(answer))) continue;
      const group = byTicket.get(key) ?? { due: [], failed: [] };
      (waits ? group.due : group.failed).push(answer);
      byTicket.set(key, group);
    }
    for (const [ticket, { due, failed }] of byTicket) {
      try {
        await this.serve(ticket, due, failed);
      } catch (error) {
        this.note(`${ticket}: the answer about its secret could not be acted on (${errorReason(error)}); tried again next run`);
      }
    }
    return result;
  }

  private async serve(key: string, due: readonly Answer[], failed: readonly Answer[]): Promise<void> {
    const { tickets, unproven, resumed, active } = this.given;
    const ticket = tickets.get(key);
    if (ticket === undefined) return;
    if (ticket.closed || ticket.status === "done") return this.mark([...due, ...failed], `${key} is closed`);
    const first = due[0];
    if (first === undefined) return;
    const live = this.workersOf(key);
    // Whatever starts or restores a worker looks the secrets up again.
    if (live.length === 0) return this.mark(due, `${key} has no session`);
    if (live.some(({ record }) => unproven.has(record.name) || resumed.has(record.name))) return;
    if (ticket.status === "held" || !active.has(refKey(first.track))) return;
    const worker = live.reduce((newest, view) => (view.record.startedAt > newest.record.startedAt ? view : newest));
    const { activity } = worker;
    if (activity?.state !== "idle") return;

    const lasting = due.filter(({ at }) => this.deps.clock.now() - Math.max(at, activity.since) >= this.given.waitMs);
    const hold = await this.deps.sessions.idleHold(worker.record);
    if (hold !== undefined) {
      const reason = LASTING[hold];
      if (reason !== undefined) await this.fail(worker, lasting, reason);
      return;
    }
    await this.give(worker, due, lasting);
  }

  /** Tells or restarts a worker that can be interrupted. */
  private async give(worker: SessionView, due: readonly Answer[], lasting: readonly Answer[]): Promise<void> {
    const had = new Set<Answer>();
    const missing = new Map<Answer, string>();
    try {
      for (const answer of due) if (await this.has(worker, answer)) had.add(answer);
      if (had.size < due.length) {
        for (const answer of due) {
          const { missing: lacks, found } = await secretReadiness(this.deps.secrets, answer);
          // The store's own reason stays out: it can name another secret.
          const refused = found.kind === "environment" && found.refused.some(({ secret }) => secret === answer.secret);
          if (lacks.length > 0) missing.set(answer, refused ? `the entry of ${answer.secret} in ${found.name} does not count; the Environments page says why` : lacks.join("; "));
        }
      }
    } catch (error) {
      this.note(`${worker.record.name}: Klyro cannot tell whether its secret is ready (${errorReason(error)}); tried again next run`);
      return this.fail(worker, lasting, "the environments or the secret store could not be read");
    }
    if (!(await this.unchanged(due))) return;
    for (const [answer, reason] of missing) await this.fail(worker, [answer], reason);
    const rest = due.filter((answer) => !missing.has(answer));
    if (rest.length === 0) return;
    if (rest.every((answer) => had.has(answer))) await this.tell(worker, rest);
    else await this.restart(worker, rest);
  }

  /** Whether the session started after the answer and has the secret. The file alone proves nothing: a restart writes it before it stops the old process. */
  private async has({ record }: SessionView, answer: Answer): Promise<boolean> {
    if (!(Date.parse(record.startedAt) > answer.at)) return false;
    const found = await this.deps.secrets.environments.forTicket(answer.track, repoOf(answer.ticket));
    return egressFileHas(this.deps.stateDir, record.name, found, answer);
  }

  private async tell({ record: { name } }: SessionView, answers: readonly Answer[]): Promise<void> {
    if (this.dry) return this.serveDry(name, `tell ${name} that it has the secret ${named(answers)}`);
    try {
      await this.deps.sessions.send(name, hasItLine(answers), { emptyBox: true });
    } catch (error) {
      this.note(`${name}: not told that it has its secret (${errorReason(error)}); tried again next run`);
      return;
    }
    this.served.add(name);
    this.act(`tell ${name} that it has the secret ${named(answers)}`);
    await this.mark(answers);
  }

  private async restart(worker: SessionView, answers: readonly Answer[]): Promise<void> {
    const { record } = worker;
    const { name } = record;
    const action = `restart ${name} with the secret ${named(answers)}`;
    if (this.dry) return this.serveDry(name, action);
    const built = await this.deps.restorer.resumeStart(record).catch((error: unknown) => ({ fail: errorReason(error) }));
    // Building the start can take a while, and the owner may have changed the answer.
    if (!(await this.unchanged(answers))) return;
    if ("fail" in built) return this.fail(worker, answers, built.fail);
    const needs = answers.map(({ secret, host }) => ({ secret, host }));
    let outcome: ResumeOutcome;
    try {
      outcome = await this.deps.sessions.restart(name, record.startedAt, "idle", { ...built.start, prompt: restartedPrompt(answers), needs });
    } catch (error) {
      if (error instanceof LockTimeoutError) {
        this.note(`${name}: the sessions lock is held; the restart with its secret is tried again next run`);
        return;
      }
      return this.fail(worker, answers, errorReason(error));
    }
    switch (outcome.kind) {
      case "not-gone":
      case "not-stalled":
        // It ended, went on or got a typed line since the look above.
        return;
      case "started":
      case "record-failed":
        if (outcome.kind === "record-failed") this.note(`${name}: restarted with its secret, but its record could not be written (${errorReason(outcome.message)})`);
        this.served.add(name);
        this.act(action);
        return this.mark(answers);
      default:
        return this.fail(worker, answers, outcome.message);
    }
  }

  /**
   * Records a failed restart for these answers and tells the manager once. Key
   * and event are saved in one write before the step goes on, as the clerk's
   * `recordNow` does it, so a stop right after neither repeats nor loses it.
   */
  private async fail({ record: { name, ref } }: SessionView, answers: readonly Answer[], why: string): Promise<void> {
    const first = answers[0];
    if (first === undefined) return;
    const reason = errorReason(why);
    const track = formatTicketRef(first.track);
    this.act(`tell the manager of ${track} that ${name} was not restarted with the secret ${named(answers)} (${reason})`);
    if (this.dry) return;
    const { state } = this.given;
    const detail = `${name} was not restarted with the secret ${named(answers)}, which the owner added (${answers.map(({ id }) => id).join(", ")}): ${reason}. Klyro does not try again; your playbook's item "A worker's request for a secret" says what to do.`;
    const event: NewEvent = { type: "secret-restart-failed", ticket: ref, session: name, detail };
    const item = { track, event: { ...event } };
    const keys = answers.map(({ decision }) => failedKey(decision));
    state.outbox.push(item);
    for (const key of keys) state.sent[key] = this.deps.clock.now();
    try {
      await this.given.save();
    } catch (error) {
      state.outbox = state.outbox.filter((queued) => queued !== item);
      for (const key of keys) delete state.sent[key];
      this.note(`${name}: its failed restart could not be recorded (${errorReason(error)})`);
    }
  }

  /** Marks the answers acted on, each by itself; one that cannot be marked is a note, and the next run looks at it again. */
  private async mark(answers: readonly Answer[], why?: string): Promise<void> {
    for (const { id } of answers) {
      if (!this.dry) {
        try {
          await this.deps.inbox.store.acted(id, SECRET_ADDED);
        } catch (error) {
          this.note(`${id} could not be marked acted on (${errorReason(error)}); tried again next run`);
          continue;
        }
      }
      if (why !== undefined) this.act(`mark ${id} acted on (${why})`);
    }
  }

  /** Whether each answer still is the one the list gave. */
  private async unchanged(answers: readonly Answer[]): Promise<boolean> {
    for (const { id, decision } of answers) {
      const now = await this.deps.inbox.store.get(id);
      if (!unactedSecretAnswer(now) || now.answer?.at !== decision.answer?.at) return false;
    }
    return true;
  }

  private async settled({ id, decision }: Answer): Promise<boolean> {
    try {
      return (await this.deps.inbox.viewOf(decision)).settled;
    } catch (error) {
      this.note(`${id} could not be read (${errorReason(error)}); tried again next run`);
      return false;
    }
  }

  /** Forgets each failed restart whose decision is no longer answered `added` and unmarked. One that cannot be read keeps its key. */
  private async dropOldKeys(unacted: readonly Decision[]): Promise<void> {
    if (this.dry) return;
    const { sent } = this.given.state;
    const old = Object.keys(sent).filter((key) => key.startsWith(SECRET_RESTART_FAILED_KEY));
    if (old.length === 0) return;
    const standing = new Set(unacted.map(failedKey));
    const files = new Set(await this.deps.inbox.store.ids());
    for (const key of old) {
      if (standing.has(key)) continue;
      const id = key.slice(SECRET_RESTART_FAILED_KEY.length).split(":", 1)[0] ?? "";
      const readable = !files.has(id) || (await this.deps.inbox.store.get(id).then(() => true, () => false));
      if (readable) delete sent[key];
    }
  }

  /** The live workers of a ticket. */
  private workersOf(key: string): SessionView[] {
    return this.given.sessions.filter(({ record, state }) => record.role === "worker" && LIVE.has(state) && record.ref.toLowerCase() === key);
  }

  private get dry(): boolean {
    return this.deps.dryRun === true;
  }

  private serveDry(name: string, line: string): void {
    this.served.add(name);
    this.act(line);
  }

  private act(line: string): void {
    this.given.report.actions.push(`${this.dry ? "would " : ""}${line}`);
  }

  private note(line: string): void {
    this.given.report.notes.push(line);
  }
}

/** The tickets a run read, by lowercase ref, with what the clerk did to them since. */
export function ticketsRead(
  fresh: readonly { readonly track: { readonly tickets: readonly { readonly ref: TicketRef; readonly status: string; readonly closed: boolean }[] } }[],
  known: ClerkState["tickets"],
): Map<string, { status: string; closed: boolean }> {
  const read = new Map<string, { status: string; closed: boolean }>();
  for (const { track } of fresh) {
    for (const ticket of track.tickets) {
      const key = refKey(ticket.ref);
      const now = known[key];
      read.set(key, { status: now?.status ?? ticket.status, closed: ticket.closed || (now !== undefined && isOver(now)) });
    }
  }
  return read;
}
