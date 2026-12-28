import { randomBytes } from "node:crypto";
import { access, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../clock.js";
import { canonicalJson } from "../decisions/model.js";
import { ensurePrivateDir, isNotFound, writeFileAtomic } from "../fsutil.js";
import { withLock } from "../lock.js";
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
  type DraftRevision,
  draftSchema,
  type DraftState,
  MAX_REVISIONS,
  reasonSchema,
  revisionHash,
  revisionSchema,
  schemaProblems,
  summarySchema,
} from "./model.js";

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
  /** One line for each draft whose `draft.json` could not be read. */
  readonly problems: string[];
}

const inputSchema = z.strictObject({ author: authorSchema, summary: summarySchema });
const bySchema = z.strictObject({ by: authorSchema });
const sendBackSchema = z.strictObject({ by: authorSchema, hash: z.string(), reason: reasonSchema });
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
 * Every write takes the lock file in `<state>/drafts/`: the live feed watches
 * that folder alone (`feedWatch` in `src/context.ts`), so a new write keeps to
 * the lock too. The store has no move to `published`: it comes with
 * the checks that guard it.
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
      const newest = newestOf(draft);
      if (base !== newest.number) throw new DraftError(`the newest revision of draft ${id} is ${newest.number}, not the one this change was made on; read it again and make the change on that one`);
      const current = await this.readRevision(draft, newest);
      if (canonicalJson(current.content) === canonicalJson(checked)) return { draft, revision: current, created: false };
      if (newest.number >= MAX_REVISIONS) throw new DraftError(`draft ${id} has ${MAX_REVISIONS} revisions, the most Klyro keeps; abandon it and start a new one`);
      const at = this.time();
      const state = draft.state === "draft" ? {} : ({ state: "draft", stateAt: at, stateBy: author } as const);
      return this.append({ ...draft, ...state }, { author, summary, content: checked, at });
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

  /** What `draft.json` holds: a draft's state, its list of revisions, and the owner's approvals and returns. */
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
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if (isNotFound(error)) return { drafts: [], problems: [] };
      throw error;
    }
    const drafts: Draft[] = [];
    const problems: string[] = [];
    for (const id of names.filter((name) => DRAFT_ID.test(name)).sort()) {
      try {
        drafts.push(await this.get(id));
      } catch (error) {
        // No draft.json: a `create` that never finished.
        if (error instanceof DraftNotFoundError) continue;
        if (!(error instanceof DraftError)) throw error;
        problems.push(error.message);
      }
    }
    return { drafts: drafts.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)), problems };
  }

  /** One revision, checked against its hash and its entry in `draft.json`; the newest by default. */
  async revision(id: string, number?: number): Promise<DraftRevision> {
    const draft = await this.get(id);
    const newest = newestOf(draft);
    const entry = number === undefined ? newest : draft.revisions.find((e) => e.number === number);
    if (entry === undefined) throw new DraftError(`draft ${id} has no such revision; its newest is ${newest.number}`);
    return this.readRevision(draft, entry);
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

  private write(file: string, value: Draft | DraftRevision): Promise<void> {
    return writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
  }

  private time(): string {
    return new Date(this.clock.now()).toISOString();
  }

  private draftFile(id: string): string {
    return join(this.dir, id, "draft.json");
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
