import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { z } from "zod";
import type { Clock } from "../clock.js";
import { type ChangeWaiter, watchForChange } from "../events/bus.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { changeIdentity, parseChangeRef, parseTicketRef, ticketIdentity } from "../refs.js";
import {
  type AnswerSignature,
  type BlindPick,
  DECISION_ID,
  type Decision,
  decisionFile,
  defaultId,
  digestOf,
  isRepoTrustDecision,
  parseDecision,
  type PostedDecision,
  postSchema,
  REPO_TRUST_ASK_EACH_TIME,
} from "./model.js";

export class DecisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecisionError";
  }
}

/** No decision has this id. */
export class DecisionNotFoundError extends DecisionError {
  constructor(id: string) {
    super(`no decision ${id}`);
    this.name = "DecisionNotFoundError";
  }
}

export interface DecisionStoreDeps {
  /** `<state>/decisions`: one JSON file per decision. */
  readonly dir: string;
  readonly clock: Clock;
  readonly waitForChange?: ChangeWaiter;
}

export interface AnswerInput {
  readonly chosen: string;
  readonly note?: string;
  readonly by: "page" | "cli" | "remote";
  /** The digest the owner saw; refused if the decision changed since. */
  readonly digest?: string;
  readonly signature?: AnswerSignature;
}

/**
 * The decision inbox on disk. Every change holds one lock and writes the
 * whole file atomically, so a reader never sees half an answer.
 */
export class DecisionStore {
  private readonly waitForChange: ChangeWaiter;

  constructor(private readonly deps: DecisionStoreDeps) {
    this.waitForChange = deps.waitForChange ?? watchForChange;
  }

  /**
   * Posts a decision. Posting the same content under the same id again
   * returns the existing entry, so a session cut off mid-post can repeat it.
   * Different content under an id in use is refused; an id whose decision
   * was withdrawn is continued as `<id>-2`, `<id>-3`, and so on.
   */
  async post(input: unknown, options: { fresh?: boolean } = {}): Promise<{ decision: Decision; created: boolean }> {
    const checked = checkedPost(input);
    const now = new Date(this.deps.clock.now());
    const base = checked.id ?? defaultId(checked.question, now);
    return this.locked(async () => {
      for (let n = 1; n < 1000; n++) {
        const id = n === 1 ? base : `${base}-${n}`;
        const posted: PostedDecision = { ...normalise(checked), id };
        const existing = await this.read(id);
        if (existing === undefined) {
          const decision: Decision = {
            version: 1,
            status: "open",
            postedAt: now.toISOString(),
            digest: digestOf(posted),
            posted,
            rawPosted: posted,
            ...(posted.important ? { blindPick: { state: "pending" } as const } : {}),
          };
          await this.write(decision);
          return { decision, created: true };
        }
        // `fresh` asks the same question again after an earlier one was settled.
        if (existing.status === "withdrawn" || options.fresh === true) continue;
        if (existing.digest === digestOf(posted)) return { decision: existing, created: false };
        // Without an id of its own, a decision posted in the same minute with the same start just takes the next number.
        if (checked.id === undefined) continue;
        throw new DecisionError(`${id} is already posted with other content; withdraw it first or use another id`);
      }
      throw new DecisionError(`too many decisions under ${base}`);
    });
  }

  async get(id: string): Promise<Decision> {
    const decision = await this.read(id);
    if (decision === undefined) throw new DecisionNotFoundError(id);
    return decision;
  }

  /** The newest decision posted under `base` (`base`, `base-2`, …), if any. */
  async latest(base: string): Promise<Decision | undefined> {
    let found: Decision | undefined;
    for (let n = 1; n < 1000; n++) {
      const next = await this.read(n === 1 ? base : `${base}-${n}`);
      if (next === undefined) return found;
      found = next;
    }
    return found;
  }

  async list(filter: { status?: Decision["status"]; track?: string; pr?: string } = {}): Promise<Decision[]> {
    const out: Decision[] = [];
    for (const name of await this.names()) {
      const decision = await this.read(name).catch(() => undefined);
      if (decision === undefined) continue;
      if (filter.status !== undefined && decision.status !== filter.status) continue;
      if (filter.track !== undefined && !sameRef(decision.posted.track, filter.track)) continue;
      if (filter.pr !== undefined && (decision.posted.pr === undefined || !sameRef(decision.posted.pr, filter.pr))) continue;
      out.push(decision);
    }
    return out.sort((a, b) => (a.postedAt < b.postedAt ? -1 : a.postedAt > b.postedAt ? 1 : a.posted.id < b.posted.id ? -1 : 1));
  }

  /** The id of every decision file, also of one that cannot be read, which `list` leaves out. */
  async ids(): Promise<string[]> {
    return (await this.names()).filter((id) => DECISION_ID.test(id));
  }

  /**
   * Records the owner's answer. It may change until the asker acts on it.
   * A signature, when given, has already been checked by the caller.
   */
  async answer(id: string, input: AnswerInput): Promise<Decision> {
    return this.locked(async () => {
      const decision = await this.get(id);
      answerProblem(decision, input);
      const next: Decision = {
        ...decision,
        status: "answered",
        answer: {
          chosen: input.chosen,
          note: input.note?.trim() ?? "",
          at: new Date(this.deps.clock.now()).toISOString(),
          by: input.by,
          ...(input.signature !== undefined ? { signature: input.signature } : {}),
        },
      };
      await this.write(next);
      return next;
    });
  }

  /**
   * Records one signed answer for several decisions under one lock. Every
   * decision is checked first, and nothing is written when one fails. The
   * signature has already been checked by the caller.
   */
  async answerMany(
    entries: readonly { id: string; digest: string }[],
    input: { chosen: string; by: "page" | "remote"; signature: AnswerSignature },
  ): Promise<Decision[]> {
    return this.locked(async () => {
      const decisions: Decision[] = [];
      for (const entry of entries) {
        const decision = await this.get(entry.id);
        answerProblem(decision, { chosen: input.chosen, digest: entry.digest });
        decisions.push(decision);
      }
      const at = new Date(this.deps.clock.now()).toISOString();
      const out: Decision[] = [];
      for (const decision of decisions) {
        const next: Decision = { ...decision, status: "answered", answer: { chosen: input.chosen, note: "", at, by: input.by, signature: input.signature } };
        await this.write(next);
        out.push(next);
      }
      return out;
    });
  }

  /** The asker acted on the answer; `chosen` must still be the answer, which is then frozen. */
  async acted(id: string, chosen: string): Promise<Decision> {
    return this.locked(async () => {
      const decision = await this.get(id);
      // Acting would freeze the answer and block withdrawing it, so the owner could no longer revoke it.
      if (isRepoTrustDecision(decision)) throw new DecisionError(`${id} is a standing folder-trust approval; it is never marked acted on`);
      if (decision.status !== "answered" || decision.answer === undefined) throw new DecisionError(`${id} has no answer yet`);
      if (decision.answer.chosen !== chosen) {
        throw new DecisionError(`${id} is now answered "${decision.answer.chosen}", not "${chosen}"; read it again`);
      }
      if (decision.acted !== undefined) return decision;
      const next: Decision = { ...decision, acted: { chosen, at: new Date(this.deps.clock.now()).toISOString() } };
      await this.write(next);
      return next;
    });
  }

  /**
   * Takes a decision back; a late answer is then refused. Refused once it was acted on.
   * With `keepDeclined`, also refused on a standing folder-trust approval the owner
   * answered "ask-each-time": withdrawing it would let the question be asked again.
   * With `answerAt`, refused unless the answer is still the one recorded then (`undefined`:
   * none), so a caller that decided from an earlier read never withdraws a newer answer.
   * `by` records that the clerk took it back, not the owner.
   */
  async withdraw(id: string, reason: string, options: { keepDeclined?: boolean; answerAt?: string | undefined; by?: "clerk" } = {}): Promise<Decision> {
    return this.locked(async () => {
      const decision = await this.get(id);
      if (decision.status === "withdrawn") return decision;
      if (decision.acted !== undefined) throw new DecisionError(`${id} was already acted on; it cannot be withdrawn`);
      if (options.keepDeclined === true && isRepoTrustDecision(decision) && decision.status === "answered" && decision.answer?.chosen === REPO_TRUST_ASK_EACH_TIME) {
        throw new DecisionError(`${id}: the owner chose to be asked for each folder; only they change that answer, in the inbox`);
      }
      if ("answerAt" in options && decision.answer?.at !== options.answerAt) throw new DecisionError(`${id} was answered since it was read; run the command again`);
      const next: Decision = { ...decision, status: "withdrawn", withdrawn: { reason, at: new Date(this.deps.clock.now()).toISOString(), ...(options.by !== undefined ? { by: options.by } : {}) } };
      await this.write(next);
      return next;
    });
  }

  async setBlindPick(id: string, pick: BlindPick): Promise<Decision> {
    return this.locked(async () => {
      const decision = await this.get(id);
      const next: Decision = { ...decision, blindPick: pick };
      await this.write(next);
      return next;
    });
  }

  /** Blocks until the decision leaves "open" or `timeoutMs` passes; returns it either way. */
  async wait(id: string, timeoutMs: number): Promise<Decision> {
    const deadline = this.deps.clock.now() + timeoutMs;
    await ensurePrivateDir(this.deps.dir);
    for (;;) {
      const decision = await this.get(id);
      const left = deadline - this.deps.clock.now();
      if (decision.status !== "open" || left <= 0) return decision;
      await this.waitForChange(this.deps.dir, Math.min(left, 30_000));
    }
  }

  /** The names of the decision files, without their ending. */
  private async names(): Promise<string[]> {
    try {
      return (await readdir(this.deps.dir)).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5));
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
  }

  private file(id: string): string {
    if (!DECISION_ID.test(id)) throw new DecisionError(`"${id}" is not a decision id`);
    return join(this.deps.dir, `${id}.json`);
  }

  private async read(id: string): Promise<Decision | undefined> {
    let text: string;
    try {
      text = await readFile(this.file(id), "utf8");
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    try {
      return parseDecision(JSON.parse(text));
    } catch (error) {
      throw new DecisionError(`${id}.json cannot be read: ${(error as Error).message}`);
    }
  }

  private async write(decision: Decision): Promise<void> {
    await ensurePrivateDir(this.deps.dir);
    // `posted` goes back exactly as the file held it, so defaults filled in on reading never change its digest.
    await writeFileAtomic(this.file(decision.posted.id), `${JSON.stringify(decisionFile(decision), null, 2)}\n`);
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(join(this.deps.dir, ".lock"), { clock: this.deps.clock, waitMs: 60_000 }, fn);
  }
}

/** Throws when `decision` cannot take an answer `chosen`, given as the owner saw it at `digest`. */
function answerProblem(decision: Decision, input: { chosen: string; digest?: string | undefined }): void {
  const id = decision.posted.id;
  if (decision.status === "withdrawn") throw new DecisionError(`${id} was withdrawn: ${decision.withdrawn?.reason ?? ""}`);
  if (decision.acted !== undefined) throw new DecisionError(`${id} was already acted on with "${decision.acted.chosen}"; its answer cannot change`);
  if (input.digest !== undefined && input.digest !== decision.digest) throw new DecisionError(`${id} changed since you read it; reload it`);
  if (!decision.posted.options.some((o) => o.id === input.chosen)) throw new DecisionError(`${id} has no option "${input.chosen}"`);
}

/** `input` as a decision to post; throws a `DecisionError` that names every problem. */
export function checkedPost(input: unknown): z.infer<typeof postSchema> {
  const parsed = postSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  throw new DecisionError(
    `the decision is not complete:\n${parsed.error.issues.map((i) => `- ${i.path.length > 0 ? `${i.path.join(".")}: ` : ""}${i.message}`).join("\n")}`,
  );
}

/** Issue refs as `owner/repo#n` in lower case, so the same issue always hashes the same. */
export function normalise(input: ReturnType<typeof postSchema.parse>): Omit<PostedDecision, "id"> {
  const ticket = (text: string) => ticketIdentity(parseTicketRef(text));
  const { id: _id, ...rest } = input;
  return {
    ...rest,
    track: ticket(input.track),
    ...(input.ticket !== undefined ? { ticket: ticket(input.ticket) } : {}),
    ...(input.pr !== undefined ? { pr: changeIdentity(parseChangeRef(input.pr)) } : {}),
  };
}

/** Whether two texts name the same ticket or change; false when one is no ref. */
export function sameRef(a: string, b: string): boolean {
  try {
    return ticketIdentity(parseTicketRef(a)) === ticketIdentity(parseTicketRef(b));
  } catch {
    return false;
  }
}
