import { randomBytes } from "node:crypto";
import { access, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { canonicalJson } from "../decisions/model.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
import { parseTicketRef } from "../refs.js";
import { issueTexts } from "./issue-text.js";
import {
  approvalSchema,
  authorSchema,
  canMove,
  contentSchema,
  type Draft,
  DRAFT_ID,
  DRAFT_VERSION,
  type DraftApproval,
  type DraftAuthor,
  type DraftContent,
  type DraftEntry,
  type DraftPublishing,
  type DraftRevision,
  type DraftSectionNotices,
  type DraftSections,
  draftSchema,
  type DraftState,
  MAX_REVISIONS,
  newSectionSchema,
  openedIssueSchema,
  openedTicket,
  opensIssue,
  type PublishedStep,
  publishTargetSchema,
  reasonSchema,
  revisionHash,
  revisionSchema,
  schemaProblems,
  sectionNoticesSchema,
  sectionsSchema,
  stepKind,
  summarySchema,
} from "./model.js";
import { type PublishStep, publishSteps } from "./publish-steps.js";

/** A change or a read of a draft that Klyro refuses. No message repeats what a draft holds. */
export class DraftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DraftError";
  }
}

/** No draft has this id. */
export class DraftNotFoundError extends DraftError {
  constructor(id: string) {
    super(`no draft ${id}`);
    this.name = "DraftNotFoundError";
  }
}

/** The text is no draft id, so no draft has it. The message leaves it out: it may be anything. */
export class DraftIdError extends DraftError {
  constructor() {
    super("that is not a draft id: use dr- and 8 lowercase hex characters");
    this.name = "DraftIdError";
  }
}

/** A file of a draft in a version this Klyro does not know, most likely a newer one's. */
export class DraftVersionError extends DraftError {
  constructor(file: string, version: number) {
    const next = version > DRAFT_VERSION ? "update Klyro to read it" : "no Klyro writes that version; restore the file from a copy";
    super(`${file} has version ${version}, and this Klyro reads version ${DRAFT_VERSION}; ${next}`);
    this.name = "DraftVersionError";
  }
}

/** A file of a draft that is missing, broken or not what `draft.json` lists. */
export class DraftDamagedError extends DraftError {
  constructor(file: string, problem: string) {
    super(`${file} is damaged: ${problem}. Klyro changed nothing; restore the file from a copy`);
    this.name = "DraftDamagedError";
  }
}

export interface DraftStoreDeps {
  readonly stateDir: string;
  readonly clock: Clock;
  /** Draws a new draft id; tests replace it. */
  readonly newId?: () => string;
}

export interface CreateInput {
  readonly author: DraftAuthor;
  readonly summary: string;
}

export interface ReviseInput extends CreateInput {
  /** The number of the revision the change was made on. */
  readonly base: number;
  readonly content: DraftContent;
}

export interface DraftWrite {
  readonly draft: Draft;
  readonly revision: DraftRevision;
  /** False when the content was the newest revision's already and nothing was written. */
  readonly created: boolean;
}

export interface DraftList {
  /** Oldest first. */
  readonly drafts: Draft[];
  /** Each draft whose `draft.json` could not be read. */
  readonly problems: DraftProblem[];
}

/** A draft that could not be read. */
export interface DraftProblem {
  /** Its id. */
  readonly draft: string;
  /** One line that names the file. */
  readonly problem: string;
}

/** A ticket Klyro published from a draft. */
export interface PublishedTicket {
  /** The ticket's key. */
  readonly key: string;
  readonly draft: string;
  /** The draft's state: only in `published` is publishing finished. */
  readonly state: DraftState;
  /** The number of the revision that was published. */
  readonly revision: number;
  /** The ticket's id in the draft. */
  readonly id: string;
  /** The hash of its section that was approved last. */
  readonly approvedHash: string;
  /** How that hash was approved after publishing; absent when the draft's approval stands for it. */
  readonly approved?: DraftSections["sections"][number]["approved"];
  /** The decisions whose signed answers approved a section of this draft: each counts once. Absent when there are none. */
  readonly usedDecisions?: readonly string[];
}

/** A draft whose parent issue Klyro opened. */
export interface PublishedTrack {
  readonly draft: string;
  readonly state: DraftState;
  /** The number of the revision that was published. */
  readonly revision: number;
  readonly parent: NonNullable<PublishedStep["issue"]>;
}

export interface PublishedTracks {
  readonly tracks: PublishedTrack[];
  /** Each draft whose `draft.json` could not be read. While there is one, a track that is not in `tracks` may still be published. */
  readonly problems: DraftProblem[];
}

export interface PublishedTickets {
  readonly tickets: PublishedTicket[];
  /** Each draft that could not be read. While there is one, a ticket that is not in `tickets` may still be published. */
  readonly problems: DraftProblem[];
}

/** A change of an approved section with the owner's login, as the runner recorded it. It can cover several edits: all since the text approved before, up to `editedAt`. */
export interface SectionEdit {
  readonly draft: string;
  /** Its place in the draft's `sections.json`, counted from 1. */
  readonly number: number;
  /** The ticket's key. */
  readonly key: string;
  readonly hash: string;
  /** When the runner recorded it. */
  readonly at: string;
  /** The time of the newest edit. */
  readonly editedAt: string;
}

export interface SectionEdits {
  readonly edits: SectionEdit[];
  /** Each draft whose edits could not be read. */
  readonly problems: DraftProblem[];
}

const inputSchema = z.strictObject({ author: authorSchema, summary: summarySchema });
const bySchema = z.strictObject({ by: authorSchema });
const sendBackSchema = z.strictObject({ by: authorSchema, hash: z.string(), reason: reasonSchema });
const beginSchema = z.strictObject({ hash: z.string(), target: publishTargetSchema });
const startSchema = z.strictObject({ step: z.string(), bodyHash: z.string().regex(/^[0-9a-f]{64}$/, "must be a sha256 in lowercase hex").exactOptional() });
const finishSchema = z.strictObject({ step: z.string(), issue: openedIssueSchema.exactOptional() });
const stepSchema = z.strictObject({ step: z.string() });
const versionSchema = z.looseObject({ version: z.number() });

/**
 * The drafts on disk, `<state>/drafts/<id>/`, the only place a draft lives
 * until it is published. A revision's file is written before `draft.json`
 * lists it, so `draft.json` decides which revisions exist, and a crash
 * between the two writes leaves the draft as it was.
 *
 * The caller says who the author is. The move to `in-review` is `toReview`,
 * for `requestReview` in `review.ts`, which checks the revision first. The
 * move to `approved` is `approve`, for `approveDraft` in `approval.ts`, which
 * checks the owner's signature first. `sendBack` takes the caller's word that
 * the owner asks, as `abandon` does; `DraftsService` in `service.ts` calls it.
 *
 * The move to `published` is `publish`, once every step of publishing is on
 * record as done. The record is written by `beginPublishing`, `startStep`,
 * `finishStep`, `stepUnconfirmed` and `stepRefused`, which only the run in
 * `publish.ts` calls. The store takes the caller's word for what the tracker
 * answered, and reads the steps themselves from the approved revision, so none
 * is skipped. It does not verify the approval's signature: the caller asks
 * `approvalStanding` before each step.
 *
 * `recordSection` takes its caller's word that the owner approved a section
 * after publishing, and `settleEdit` that the owner asks.
 *
 * Every write takes the lock file in `<state>/drafts/`: the live feed watches
 * that folder alone (`feedWatch` in `src/context.ts`), so a new write keeps to
 * the lock too.
 */
export class DraftStore {
  private readonly dir: string;
  private readonly clock: Clock;
  private readonly newId: () => string;

  constructor(deps: DraftStoreDeps) {
    this.dir = draftsDir(deps.stateDir);
    this.clock = deps.clock;
    this.newId = deps.newId ?? (() => `dr-${randomBytes(4).toString("hex")}`);
  }

  /** Writes revision 1 of a new draft. */
  async create(content: DraftContent, input: CreateInput): Promise<DraftWrite> {
    const checked = checkContent(content);
    const { author, summary } = checkInput(input);
    return this.locked(async () => {
      const id = await this.freeId();
      const at = this.time();
      const draft: Draft = { version: DRAFT_VERSION, id, createdAt: at, state: "draft", stateAt: at, stateBy: author, revisions: [], approvals: [], returns: [] };
      return this.append(draft, { author, summary, content: checked, at });
    });
  }

  /** Writes the next revision, made on revision `base`, and takes the draft back to `draft`. */
  async revise(id: string, input: ReviseInput): Promise<DraftWrite> {
    await this.get(id);
    const { base, content, ...rest } = input;
    const checked = checkContent(content);
    const { author, summary } = checkInput(rest);
    return this.locked(async () => {
      const draft = await this.get(id);
      if (draft.state !== "draft" && !canMove(draft.state, "draft")) throw new DraftError(`draft ${id} is ${draft.state} and takes no new revision`);
      if (hasSteps(draft)) throw new DraftError(`publishing draft ${id} has begun, so it takes no new revision`);
      const newest = newestOf(draft);
      if (base !== newest.number) throw new DraftError(`the newest revision of draft ${id} is ${newest.number}, not the one this change was made on; read it again and make the change on that one`);
      const current = await this.readRevision(draft, newest);
      if (canonicalJson(current.content) === canonicalJson(checked)) return { draft, revision: current, created: false };
      if (newest.number >= MAX_REVISIONS) throw new DraftError(`draft ${id} has ${MAX_REVISIONS} revisions, the most Klyro keeps; abandon it and start a new one`);
      const at = this.time();
      const state = draft.state === "draft" ? {} : ({ state: "draft", stateAt: at, stateBy: author } as const);
      // A record with no step stands for a run that opened nothing, on the revision before this one.
      const { publishing: _publishing, ...rest } = draft;
      return this.append({ ...rest, ...state }, { author, summary, content: checked, at });
    });
  }

  /** Gives a draft up for good. Only the owner may. */
  async abandon(id: string, input: { readonly by: DraftAuthor }): Promise<Draft> {
    await this.get(id);
    const { by } = checkBy(input);
    if (by.kind !== "owner") throw new DraftError("only the owner abandons a draft");
    return this.locked(async () => {
      const draft = await this.get(id);
      if (!canMove(draft.state, "abandoned")) throw new DraftError(`draft ${id} is ${draft.state} and cannot be abandoned`);
      if (draft.publishing?.steps.some(({ name, doneAt }) => name === "register" && doneAt !== undefined)) {
        throw new DraftError(`the track of draft ${id} is registered already, so the draft cannot be abandoned; run publishing again, which has only its last steps left`);
      }
      const next: Draft = { ...draft, state: "abandoned", stateAt: this.time(), stateBy: by };
      await this.write(this.draftFile(id), next);
      return next;
    });
  }

  /**
   * Moves a draft to `in-review` for the revision with this hash. Only
   * `requestReview` calls it, once its checks of that revision passed.
   */
  async toReview(id: string, input: { readonly by: DraftAuthor; readonly hash: string }): Promise<Draft> {
    const { by } = checkBy({ by: input.by });
    return this.locked(async () => {
      const draft = await this.get(id);
      if (draft.state !== "draft") throw new DraftError(`draft ${id} is ${draft.state} and cannot go to review`);
      const newest = await this.readRevision(draft, newestOf(draft));
      if (newest.hash !== input.hash) throw new DraftError(`draft ${id} got a new revision while Klyro checked the one before it; ask again for the review`);
      const next: Draft = { ...draft, state: "in-review", stateAt: this.time(), stateBy: by };
      await this.write(this.draftFile(id), next);
      return next;
    });
  }

  /**
   * Records the owner's approval of the newest revision and moves the draft to
   * `approved`, where it may be already. Only `approveDraft` calls it, once it
   * verified the signature outside the lock; `seen` is the draft as it was
   * then, and a draft that moved on since is refused.
   */
  async approve(id: string, input: { readonly approval: DraftApproval; readonly seen: { readonly state: DraftState; readonly approvals: number; readonly returns: number } }): Promise<Draft> {
    const approval = check(approvalSchema, input.approval, "approval");
    const { seen } = input;
    return this.locked(async () => {
      const draft = await this.get(id);
      if (draft.state !== "in-review" && draft.state !== "approved") throw new DraftError(`draft ${id} is ${draft.state} and cannot be approved`);
      const newest = await this.readRevision(draft, newestOf(draft));
      if (draft.state !== seen.state || draft.approvals.length !== seen.approvals || draft.returns.length !== seen.returns || newest.number !== approval.revision || newest.hash !== approval.hash) {
        throw new DraftError(`draft ${id} changed while you were approving it; read it again`);
      }
      const next: Draft = { ...draft, state: "approved", stateAt: this.time(), stateBy: { kind: "owner" }, approvals: [...draft.approvals, approval] };
      await this.write(this.draftFile(id), next);
      return next;
    });
  }

  /** Sends the revision with this hash back from `in-review` to `draft`, with the owner's reason. Only the owner may. */
  async sendBack(id: string, input: { readonly by: DraftAuthor; readonly hash: string; readonly reason: string }): Promise<Draft> {
    await this.get(id);
    const { by, hash, reason } = check(sendBackSchema, input, "input");
    if (by.kind !== "owner") throw new DraftError("only the owner sends a draft back");
    return this.locked(async () => {
      const draft = await this.get(id);
      if (draft.state !== "in-review") throw new DraftError(`draft ${id} is ${draft.state}; only one in review is sent back`);
      const newest = newestOf(draft);
      if (newest.hash !== hash) throw new DraftError(`that is not the newest revision of draft ${id}, which is ${newest.number}; read that one first`);
      const at = this.time();
      const next: Draft = { ...draft, state: "draft", stateAt: at, stateBy: by, returns: [...draft.returns, { revision: newest.number, hash, at, reason }] };
      await this.write(this.draftFile(id), next);
      return next;
    });
  }

  /**
   * Starts the record of publishing for the revision with this hash, which must
   * be the newest and the one approved last. A record with no step in it is
   * replaced: the run that made it opened nothing.
   */
  async beginPublishing(id: string, input: z.input<typeof beginSchema>): Promise<Draft> {
    const { hash, target } = checkFor(id, beginSchema, input);
    return this.locked(async () => {
      const draft = await this.get(id);
      if (draft.state !== "approved") throw new DraftError(`draft ${id} is ${draft.state}, and only an approved one is published`);
      if (hasSteps(draft)) throw new DraftError(`publishing draft ${id} has begun already; go on with its next step`);
      const revision = await this.readRevision(draft, newestOf(draft));
      if (revision.hash !== hash) throw new DraftError(`that is not the newest revision of draft ${id}, which is ${revision.number}`);
      if (draft.approvals.at(-1)?.hash !== hash) throw new DraftError(`the last approval of draft ${id} is not for that revision; approve it first`);
      const repository = revision.content.repositories.find((name) => name.toLowerCase() === target.repository.toLowerCase());
      if (repository === undefined) throw new DraftError(`the parent issue of draft ${id} must be in one of the repositories the draft changes`);
      // Refuses a revision whose tickets have no order, before a record begins for it.
      stepsOf(revision);
      return this.record(draft, { revision: revision.number, hash, at: this.time(), target: { ...target, repository }, steps: [] });
    });
  }

  /**
   * Records an attempt at a step, before its request is sent. Only the first
   * step that is not done may start; one begun before counts one more attempt.
   * A step that opens an issue names the hash of the body it sends, the same
   * at each attempt.
   */
  async startStep(id: string, input: z.input<typeof startSchema>): Promise<Draft> {
    const { step: name, bodyHash } = checkFor(id, startSchema, input);
    return this.locked(async () => {
      const { draft, publishing, revision, steps } = await this.publishing(id, ["approved"]);
      const done = publishing.steps.filter(({ doneAt }) => doneAt !== undefined);
      const next = steps[done.length];
      if (next === undefined) throw new DraftError(`every step of publishing draft ${id} is done`);
      if (next.name !== name) throw new DraftError(`that is not the next step of publishing draft ${id}, which is number ${done.length + 1} of ${steps.length}`);
      if ((bodyHash !== undefined) !== opensIssue(next.kind)) throw new DraftError(`a step of publishing draft ${id} names the hash of a body exactly when it opens an issue`);
      const at = this.time();
      const begun = publishing.steps[done.length];
      if (begun !== undefined) {
        if (begun.bodyHash !== bodyHash) throw new DraftError(`the body of this issue of draft ${id} is not the one Klyro sent before`);
        const { unconfirmedAt: _unconfirmedAt, ...kept } = begun;
        return this.record(draft, { ...publishing, steps: [...done, { ...kept, attemptedAt: at, attempts: begun.attempts + 1 }] });
      }
      const sectionHash = next.kind === "ticket" ? issueTexts(revision).tickets.find((ticket) => ticket.id === next.ticket)?.sectionHash : undefined;
      const first: PublishedStep = { name, startedAt: at, attemptedAt: at, attempts: 1, ...(bodyHash === undefined ? {} : { bodyHash }), ...(sectionHash === undefined ? {} : { sectionHash }) };
      return this.record(draft, { ...publishing, steps: [...done, first] });
    });
  }

  /** Records that the step under way is done, with the issue it opened. Also for an abandoned draft, whose issues must still be listed. */
  async finishStep(id: string, input: z.input<typeof finishSchema>): Promise<Draft> {
    const { step: name, issue } = checkFor(id, finishSchema, input);
    return this.onOpenStep(id, name, (step, { target }) => {
      if ((issue !== undefined) !== opensIssue(stepKind(name))) throw new DraftError(`a step of publishing draft ${id} is done with an issue exactly when it opens one`);
      if (issue !== undefined && parseTicketRef(issue.key).provider !== target.tracker) throw new DraftError(`the issue is not on the tracker that draft ${id} is published on`);
      return { ...step, doneAt: this.time(), ...(issue === undefined ? {} : { issue }) };
    });
  }

  /** Records that the attempt under way may or may not have opened its issue. Also for an abandoned draft. */
  async stepUnconfirmed(id: string, input: z.input<typeof stepSchema>): Promise<Draft> {
    const { step: name } = checkFor(id, stepSchema, input);
    return this.onOpenStep(id, name, (step) => {
      if (!opensIssue(stepKind(name))) throw new DraftError(`that step of publishing draft ${id} opens no issue`);
      return { ...step, unconfirmedAt: this.time() };
    });
  }

  /**
   * Records that the attempt under way surely opened nothing: the step leaves
   * the record when that was its only attempt, and stays after an earlier one,
   * which may still have opened an issue. Also for an abandoned draft.
   */
  async stepRefused(id: string, input: z.input<typeof stepSchema>): Promise<Draft> {
    const { step: name } = checkFor(id, stepSchema, input);
    return this.onOpenStep(id, name, (step) => (step.attempts === 1 ? undefined : step));
  }

  /** Moves a draft to `published`, once every step of its approved revision is done. */
  async publish(id: string): Promise<Draft> {
    return this.locked(async () => {
      const { draft, publishing, steps } = await this.publishing(id, ["approved"]);
      const done = publishing.steps.filter(({ doneAt }) => doneAt !== undefined).length;
      if (done !== steps.length) throw new DraftError(`publishing draft ${id} is not finished: ${done} of ${steps.length} steps are done`);
      const next: Draft = { ...draft, state: "published", stateAt: this.time(), stateBy: { kind: "klyro" } };
      await this.write(this.draftFile(id), next);
      return next;
    });
  }

  /**
   * Records that the owner approved the section of a published ticket as it is
   * now. False, with nothing written, when that hash is the one approved last.
   * A signed answer counts once: a decision that is on record already is refused.
   */
  async recordSection(id: string, input: z.input<typeof newSectionSchema>): Promise<boolean> {
    const section = checkFor(id, newSectionSchema, input);
    return this.locked(async () => {
      const draft = await this.get(id);
      const kept = await this.readSections(id);
      const ticket = publishedOf(draft, kept).find((published) => published.id === section.ticket);
      if (ticket === undefined) throw new DraftError(`draft ${id} has published no such ticket, so no section of it is recorded`);
      const { approved } = section;
      if (approved.kind === "signed-decision" && usedDecisions(kept).includes(approved.decision)) throw new DraftError(`the answer to ${approved.decision} approved a section of draft ${id} already, and it counts once`);
      if (ticket.approvedHash === section.hash) return false;
      await this.write(this.sectionsFile(id), { version: DRAFT_VERSION, draft: id, sections: [...kept, { ...section, at: this.time() }] });
      return true;
    });
  }

  /** Every ticket the records of publishing say was opened, whatever became of its draft. No marker in an issue counts. */
  async publishedTickets(): Promise<PublishedTickets> {
    const { drafts, problems } = await this.list();
    const tickets: PublishedTicket[] = [];
    for (const draft of drafts) {
      try {
        tickets.push(...(await this.ticketsOf(draft)));
      } catch (error) {
        if (!(error instanceof DraftError)) throw error;
        problems.push({ draft: draft.id, problem: error.message });
      }
    }
    return { tickets, problems };
  }

  /**
   * Every edit of an approved section with the owner's login that the owner
   * has not settled. A `sections.json` whose `draft.json` is missing is a
   * problem too, so that it hides no edit.
   */
  async openEdits(): Promise<SectionEdits> {
    const { drafts, problems } = await this.list();
    const edits: SectionEdit[] = [];
    const read = async (id: string, open: () => Promise<SectionEdit[]>) => {
      try {
        edits.push(...(await open()));
      } catch (error) {
        if (!(error instanceof DraftError)) throw error;
        problems.push({ draft: id, problem: error.message });
      }
    };
    // Taken before the loops: `read` adds to `problems`.
    const listed = new Set([...drafts.map(({ id }) => id), ...problems.map(({ draft }) => draft)]);
    for (const draft of drafts) {
      await read(draft.id, async () => {
        const recorded = this.editsOf(draft, await this.readSections(draft.id));
        const settled = recorded.length === 0 ? [] : await this.readNotices(draft.id);
        return recorded.filter((edit) => !isSettled(settled, edit));
      });
    }
    for (const id of await this.ids()) {
      if (listed.has(id)) continue;
      await read(id, async () => {
        if ((await readText(this.sectionsFile(id))) !== undefined) throw new DraftDamagedError(this.draftFile(id), "it is missing");
        return [];
      });
    }
    return { edits, problems };
  }

  /** Records that the owner settled the edit with this number. `settled` is false, with nothing written, when they had before. */
  async settleEdit(id: string, number: number): Promise<{ readonly edit: SectionEdit; readonly settled: boolean }> {
    // Refuses an unknown draft before the lock, which writes in the folder of the drafts. The read under the lock is the one that counts.
    await this.get(id);
    return this.locked(async () => {
      const edit = this.editsOf(await this.get(id), await this.readSections(id)).find((recorded) => recorded.number === number);
      if (edit === undefined) throw new DraftError(`draft ${id} has no edit of an approved section with that number`);
      const settled = await this.readNotices(id);
      if (isSettled(settled, edit)) return { edit, settled: false };
      const { hash, at } = edit;
      await this.write(this.noticesFile(id), { version: DRAFT_VERSION, draft: id, settled: [...settled, { number, hash, at }] });
      return { edit, settled: true };
    });
  }

  /** The tickets of one draft as `publishedTickets` gives them; it throws when that draft cannot be read. */
  async publishedTicketsOf(id: string): Promise<PublishedTicket[]> {
    return this.ticketsOf(await this.get(id));
  }

  /** Every draft whose record of publishing says that its parent issue was opened, whatever became of it. */
  async publishedTracks(): Promise<PublishedTracks> {
    const { drafts, problems } = await this.list();
    const tracks = drafts.flatMap(({ id, state, publishing }) => {
      const parent = publishing?.steps.find(({ name, doneAt }) => stepKind(name) === "parent" && doneAt !== undefined)?.issue;
      return publishing === undefined || parent === undefined ? [] : [{ draft: id, state, revision: publishing.revision, parent }];
    });
    return { tracks, problems };
  }

  /** What `draft.json` holds: a draft's state, its list of revisions, the owner's approvals and returns, and the record of publishing. */
  async get(id: string): Promise<Draft> {
    if (!DRAFT_ID.test(id)) throw new DraftIdError();
    const file = this.draftFile(id);
    const text = await readText(file);
    if (text === undefined) throw new DraftNotFoundError(id);
    const draft = parseFile(file, text, draftSchema);
    if (draft.id !== id) throw new DraftDamagedError(file, "id: is another draft's");
    return draft;
  }

  /** Every draft whose `draft.json` can be read, and a problem for each that cannot. */
  async list(): Promise<DraftList> {
    const drafts: Draft[] = [];
    const problems: DraftProblem[] = [];
    for (const id of await this.ids()) {
      try {
        drafts.push(await this.get(id));
      } catch (error) {
        // No draft.json: a `create` that never finished.
        if (error instanceof DraftNotFoundError) continue;
        if (!(error instanceof DraftError)) throw error;
        problems.push({ draft: id, problem: error.message });
      }
    }
    return { drafts: drafts.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)), problems };
  }

  /** The ids that have a folder, sorted, an unfinished `create`'s included. */
  private async ids(): Promise<string[]> {
    try {
      return (await readdir(this.dir)).filter((name) => DRAFT_ID.test(name)).sort();
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
  }

  /** One revision, checked against its hash and its entry in `draft.json`; the newest by default. */
  async revision(id: string, number?: number): Promise<DraftRevision> {
    const draft = await this.get(id);
    const newest = newestOf(draft);
    const entry = number === undefined ? newest : draft.revisions.find((e) => e.number === number);
    if (entry === undefined) throw new DraftError(`draft ${id} has no such revision; its newest is ${newest.number}`);
    return this.readRevision(draft, entry);
  }

  /**
   * A draft in one of these states, with its record of publishing, the revision
   * that is for, and every step of that revision. Call it under the lock.
   */
  private async publishing(id: string, states: readonly DraftState[]): Promise<{ draft: Draft; publishing: DraftPublishing; revision: DraftRevision; steps: PublishStep[] }> {
    const draft = await this.get(id);
    const { state, publishing } = draft;
    if (!states.includes(state)) throw new DraftError(`draft ${id} is ${state}, so this step of publishing it cannot be recorded`);
    if (publishing === undefined) throw new DraftError(`publishing draft ${id} has not begun`);
    const revision = await this.readRevision(draft, newestOf(draft));
    if (revision.hash !== publishing.hash) throw new DraftError(`the newest revision of draft ${id} is not the one whose publishing began`);
    const steps = stepsOf(revision);
    if (publishing.steps.some(({ name }, i) => name !== steps[i]?.name)) throw new DraftDamagedError(this.draftFile(id), "publishing.steps: are not the steps of the approved revision, in order");
    return { draft, publishing, revision, steps };
  }

  /** Changes the step under way, which must have this name; `change` gives undefined to take it out of the record. */
  private onOpenStep(id: string, name: string, change: (step: PublishedStep, publishing: DraftPublishing) => PublishedStep | undefined): Promise<Draft> {
    return this.locked(async () => {
      const { draft, publishing } = await this.publishing(id, ["approved", "abandoned"]);
      // Only the last step may be unfinished.
      const step = publishing.steps.at(-1);
      if (step === undefined || step.name !== name || step.doneAt !== undefined) throw new DraftError(`that step of publishing draft ${id} is not under way`);
      const next = change(step, publishing);
      if (next === step) return draft;
      return this.record(draft, { ...publishing, steps: [...publishing.steps.slice(0, -1), ...(next === undefined ? [] : [next])] });
    });
  }

  private async record(draft: Draft, publishing: DraftPublishing): Promise<Draft> {
    const next: Draft = { ...draft, publishing };
    await this.write(this.draftFile(draft.id), next);
    return next;
  }

  private async readRevision(draft: Draft, entry: DraftEntry): Promise<DraftRevision> {
    const file = this.revisionFile(draft.id, entry.number);
    const text = await readText(file);
    if (text === undefined) throw new DraftDamagedError(file, "it is missing");
    const revision = parseFile(file, text, revisionSchema);
    if (revision.draft !== draft.id) throw new DraftDamagedError(file, "draft: is another draft's");
    if (revision.number !== entry.number) throw new DraftDamagedError(file, "number: is another revision's");
    if (revisionHash(revision) !== revision.hash) throw new DraftDamagedError(file, "hash: is not the hash of what the file holds");
    for (const key of ["hash", "author", "at", "summary"] as const) {
      if (canonicalJson(revision[key]) !== canonicalJson(entry[key])) throw new DraftDamagedError(file, `${key}: differs from its entry in ${this.draftFile(draft.id)}`);
    }
    return revision;
  }

  private async ticketsOf(draft: Draft): Promise<PublishedTicket[]> {
    return publishedOf(draft, await this.readSections(draft.id));
  }

  /** The sections approved after publishing, oldest first; none when there is no file. */
  private async readSections(id: string): Promise<DraftSections["sections"]> {
    const file = this.sectionsFile(id);
    const text = await readText(file);
    if (text === undefined) return [];
    const { draft, sections } = parseFile(file, text, sectionsSchema);
    if (draft !== id) throw new DraftDamagedError(file, "draft: is another draft's");
    return sections;
  }

  /** The entries of `sections.json` that are the owner's edits. One of a ticket `draft.json` does not list as published is damage: left out, it would hide the edit. */
  private editsOf(draft: Draft, sections: DraftSections["sections"]): SectionEdit[] {
    const tickets = publishedOf(draft, sections);
    return sections.flatMap(({ ticket, hash, at, approved }, index) => {
      if (approved.kind !== "owner-edit") return [];
      const key = tickets.find(({ id }) => id === ticket)?.key;
      if (key === undefined) throw new DraftDamagedError(this.draftFile(draft.id), "publishing: lacks a ticket that sections.json names");
      return [{ draft: draft.id, number: index + 1, key, hash, at, editedAt: approved.editedAt }];
    });
  }

  /** What the owner settled. A file that is missing or cannot be read settles nothing, so it hides no edit, and the next settling writes it new. */
  private async readNotices(id: string): Promise<DraftSectionNotices["settled"]> {
    const file = this.noticesFile(id);
    try {
      const text = await readText(file);
      if (text === undefined) return [];
      const { draft, settled } = parseFile(file, text, sectionNoticesSchema);
      return draft === id ? settled : [];
    } catch (error) {
      if (error instanceof DraftError) return [];
      throw error;
    }
  }

  /** Writes the next revision's file, then the `draft.json` that lists it. Call it under the lock. */
  private async append(draft: Draft, made: Pick<DraftRevision, "author" | "summary" | "content" | "at">): Promise<DraftWrite> {
    const last = draft.revisions.at(-1)?.number ?? null;
    const { author, summary, content, at } = made;
    const unsigned = { version: DRAFT_VERSION, draft: draft.id, number: (last ?? 0) + 1, base: last, author, at, summary, content } as const;
    const revision: DraftRevision = { ...unsigned, hash: revisionHash(unsigned) };
    const next: Draft = { ...draft, revisions: [...draft.revisions, { number: revision.number, hash: revision.hash, author, at, summary }] };
    await ensurePrivateDir(join(this.dir, draft.id));
    await ensurePrivateDir(join(this.dir, draft.id, "revisions"));
    await this.write(this.revisionFile(draft.id, revision.number), revision);
    await this.write(this.draftFile(draft.id), next);
    return { draft: next, revision, created: true };
  }

  /** A new id that no folder has, an unfinished `create`'s included. Call it under the lock. */
  private async freeId(): Promise<string> {
    for (;;) {
      const id = this.newId();
      if (!DRAFT_ID.test(id)) throw new DraftError("the source of draft ids gave something that is not a draft id");
      try {
        await access(join(this.dir, id));
      } catch (error) {
        if (isNotFound(error)) return id;
        throw error;
      }
    }
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(join(this.dir, ".lock"), { clock: this.clock, waitMs: 60_000, retryMs: 100 }, fn);
  }

  private write(file: string, value: Draft | DraftRevision | DraftSections | DraftSectionNotices): Promise<void> {
    return writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
  }

  private time(): string {
    return new Date(this.clock.now()).toISOString();
  }

  private draftFile(id: string): string {
    return join(this.dir, id, "draft.json");
  }

  private sectionsFile(id: string): string {
    return join(this.dir, id, "sections.json");
  }

  private noticesFile(id: string): string {
    return join(this.dir, id, "section-notices.json");
  }

  private revisionFile(id: string, number: number): string {
    return join(this.dir, id, "revisions", `${number}.json`);
  }
}

/** The folder of the drafts, which also holds their lock file. */
export const draftsDir = (stateDir: string): string => join(stateDir, "drafts");

/** The newest revision's entry in `draft.json`. */
export function newestOf(draft: Draft): DraftEntry {
  // The schema refuses a draft without a revision.
  return draft.revisions.at(-1) as DraftEntry;
}

/** Whether publishing began. A record with no step counts as none: nothing was opened. */
const hasSteps = (draft: Draft): boolean => (draft.publishing?.steps.length ?? 0) > 0;

/** The decisions whose signed answers approved one of these sections. */
const usedDecisions = (sections: DraftSections["sections"]): string[] => sections.flatMap(({ approved }) => (approved.kind === "signed-decision" ? [approved.decision] : []));

/** The tickets of a draft whose step is done, each with the hash approved last: its newest of `sections`, else the one published. */
function publishedOf({ id: draft, state, publishing }: Draft, sections: DraftSections["sections"]): PublishedTicket[] {
  const used = usedDecisions(sections);
  return (publishing?.steps ?? []).flatMap(({ name, doneAt, issue, sectionHash }) => {
    const id = openedTicket(name);
    // The schema gives a ticket's step a `sectionHash`, and once it is done an issue.
    if (id === undefined || doneAt === undefined || issue === undefined || sectionHash === undefined || publishing === undefined) return [];
    const later = sections.findLast(({ ticket }) => ticket === id);
    return [{ key: issue.key, draft, state, revision: publishing.revision, id, approvedHash: later?.hash ?? sectionHash, ...(later === undefined ? {} : { approved: later.approved }), ...(used.length === 0 ? {} : { usedDecisions: used }) }];
  });
}

const isSettled = (settled: DraftSectionNotices["settled"], { number, hash, at }: SectionEdit): boolean =>
  settled.some((entry) => entry.number === number && entry.hash === hash && entry.at === at);

/** The steps that publish this revision. */
function stepsOf(revision: DraftRevision): PublishStep[] {
  try {
    return publishSteps(revision.content);
  } catch (error) {
    throw new DraftError(`revision ${revision.number} of draft ${revision.draft} cannot be published: ${(error as Error).message}`);
  }
}

/** `check` for a draft that exists already; the refusal names it. */
function checkFor<S extends z.ZodType>(id: string, schema: S, input: unknown): z.infer<S> {
  if (!DRAFT_ID.test(id)) throw new DraftIdError();
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new DraftError(`Klyro did not save this for draft ${id}:\n${schemaProblems(parsed.error, "input").join("\n")}`);
  return parsed.data;
}

function check<S extends z.ZodType>(schema: S, value: unknown, root: string): z.infer<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new DraftError(`Klyro did not save this:\n${schemaProblems(parsed.error, root).join("\n")}`);
  return parsed.data;
}

const checkContent = (content: unknown): DraftContent => check(contentSchema, content, "content");
const checkInput = (input: unknown): z.infer<typeof inputSchema> => check(inputSchema, input, "input");

/** Who asks for a move, checked. */
export const checkBy = (input: unknown): z.infer<typeof bySchema> => check(bySchema, input, "input");

/** A file's text, or undefined when it does not exist. */
async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw new DraftError(`${file} could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
  }
}

/** A draft's file, its version checked first, so a newer Klyro's file is never called damaged. */
function parseFile<S extends z.ZodType>(file: string, text: string, schema: S): z.infer<S> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's message quotes a piece of the file, so it is left out.
    throw new DraftDamagedError(file, "it is not valid JSON");
  }
  const versioned = versionSchema.safeParse(raw);
  if (versioned.success && versioned.data.version !== DRAFT_VERSION) throw new DraftVersionError(file, versioned.data.version);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new DraftDamagedError(file, schemaProblems(parsed.error, "the file").join("; "));
  return parsed.data;
}
