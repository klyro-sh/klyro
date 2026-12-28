import { z } from "zod";
import { canonicalJson, digestOf } from "../decisions/model.js";
import { isRepoName } from "../patterns.js";
import { LINE_END } from "../text.js";

/**
 * A track that does not exist yet (SPEC "Track Authoring", "The draft"): its
 * content, its revisions and its states. The schemas are strict and change
 * nothing, so what is read back is what was written, and no message about a
 * refused value repeats the value: a draft may hold a secret somebody pasted.
 */

/** A draft's id: `dr-` and 8 lowercase hex characters. */
export const DRAFT_ID = /^dr-[0-9a-f]{8}$/;
/** The id of a ticket or a requirement within its draft. */
export const LOCAL_ID = /^[a-z][a-z0-9-]{0,39}$/;
/** The version of both files this build reads and writes. */
export const DRAFT_VERSION = 1;
/** The most revisions one draft keeps. */
export const MAX_REVISIONS = 1_000;
/** The most text one ticket holds, every string counted. */
export const MAX_TICKET_TEXT = 20_000;
/** The most text a draft holds outside its tickets, every string counted. */
export const MAX_OTHER_TEXT = 40_000;
/** The most repositories a draft names, those it changes and those it only reads together. */
export const MAX_REPOSITORIES = 20;
/** The most bytes the canonical JSON of one content takes in UTF-8. */
export const MAX_CONTENT_BYTES = 1024 * 1024;

const ONE_LINE = "must be one line";
const ID_RULE = "must be a lowercase letter, then up to 39 lowercase letters, digits or dashes";

const text = (max: number, min = 0) => z.string().min(min).max(max);
const line = (max: number) => text(max, 1).refine((value) => !LINE_END.test(value), ONE_LINE);
const localId = z.string().regex(LOCAL_ID, ID_RULE);
const repository = z.string().refine(isRepoName, "must be a repository as owner/repo");

/** Whether no name stands twice in `names`, in any letter case. */
const distinct = (names: readonly string[]): boolean => new Set(names.map((name) => name.toLowerCase())).size === names.length;

/** A path inside a repository: relative, with no empty, `.` or `..` segment and no backslash. */
function isInnerPath(path: string): boolean {
  return !path.includes("\\") && path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** The lengths of every string value in `value`, added up; keys, numbers and booleans do not count. */
function textLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (value === null || typeof value !== "object") return 0;
  return Object.values(value).reduce<number>((sum, inner) => sum + textLength(inner), 0);
}

const ticketSchema = z
  .strictObject({
    id: localId,
    repository,
    title: line(200),
    problem: text(8_000),
    outcome: text(4_000),
    acceptance: z.array(text(1_000, 1)).max(30),
    outOfScope: z.array(text(500, 1)).max(20),
    covers: z.array(localId).max(100),
    dependsOn: z.array(localId).max(99),
  })
  .refine((ticket) => textLength(ticket) <= MAX_TICKET_TEXT, `the texts of one ticket must add up to at most ${MAX_TICKET_TEXT} characters`);

export const contentSchema = z
  .strictObject({
    title: line(200),
    objective: text(4_000),
    background: text(20_000),
    approach: text(20_000),
    requirements: z.array(z.strictObject({ id: localId, text: text(1_000, 1) })).max(100),
    nonGoals: z.array(text(1_000, 1)).max(50),
    assumptions: z.array(text(1_000, 1)).max(50),
    /** The repositories the track changes. */
    repositories: z.array(repository).max(MAX_REPOSITORIES).refine(distinct, "must not name a repository twice, in any letter case"),
    /** The repositories the track only reads: no ticket may be for one. */
    references: z.array(repository).refine(distinct, "must not name a repository twice, in any letter case"),
    decisions: z
      .array(
        z.strictObject({
          decision: text(1_000, 1),
          reason: text(1_000, 1),
          alternatives: z.array(z.strictObject({ option: text(1_000, 1), whyNot: text(1_000, 1) })).max(10),
        }),
      )
      .max(50),
    risks: z.array(z.strictObject({ risk: text(1_000, 1), mitigation: text(1_000) })).max(50),
    openQuestions: z.array(z.strictObject({ question: text(1_000, 1), blocking: z.boolean() })).max(50),
    evidence: z
      .array(
        z.strictObject({
          repository,
          commit: z.string().regex(/^[0-9a-f]{40}$/, "must be 40 lowercase hex characters"),
          path: line(500).refine(isInnerPath, "must be a relative path with no empty, . or .. segment and no backslash"),
          line: z.number().int().positive().exactOptional(),
          note: text(500),
        }),
      )
      .max(100),
    tickets: z.array(ticketSchema).max(100),
  })
  // Too many in `repositories` alone is that field's own problem.
  .refine(({ repositories, references }) => repositories.length > MAX_REPOSITORIES || repositories.length + references.length <= MAX_REPOSITORIES, {
    path: ["references"],
    message: `repositories and references together must hold at most ${MAX_REPOSITORIES}`,
  })
  .refine(({ repositories, references }) => !references.some((name) => repositories.some((other) => other.toLowerCase() === name.toLowerCase())), {
    path: ["references"],
    message: "must not name one of repositories, in any letter case",
  })
  .refine(({ tickets: _tickets, ...rest }) => textLength(rest) <= MAX_OTHER_TEXT, `the texts outside tickets must add up to at most ${MAX_OTHER_TEXT} characters`)
  .refine((content) => Buffer.byteLength(canonicalJson(content), "utf8") <= MAX_CONTENT_BYTES, "the content must take at most 1 MiB as canonical JSON");

export type DraftContent = z.infer<typeof contentSchema>;
export type DraftTicket = DraftContent["tickets"][number];

const owner = z.strictObject({ kind: z.literal("owner") });
const session = z.strictObject({ kind: z.literal("session"), session: line(120) });
/** Who wrote a revision or abandoned a draft. */
export const authorSchema = z.discriminatedUnion("kind", [owner, session], "must be the owner or a session");
export type DraftAuthor = z.infer<typeof authorSchema>;

/** The one-line summary of a revision. */
export const summarySchema = line(200);

const hash = z.string().regex(/^[0-9a-f]{64}$/, "must be a sha256 in lowercase hex");
const time = z.iso.datetime("must be an ISO 8601 time in UTC");
const number = z.number().int().min(1).max(MAX_REVISIONS);

export const revisionSchema = z
  .strictObject({
    version: z.literal(DRAFT_VERSION),
    draft: z.string().regex(DRAFT_ID, "must be a draft id"),
    number,
    base: number.nullable(),
    author: authorSchema,
    at: time,
    summary: summarySchema,
    content: contentSchema,
    hash,
  })
  // A change is refused unless its base is the newest revision, so no other base can be stored.
  .refine((revision) => revision.base === (revision.number === 1 ? null : revision.number - 1), { path: ["base"], message: "must be the revision before this one, or null for the first" });

/** One revision of one draft. It never changes once `draft.json` lists it. */
export type DraftRevision = z.infer<typeof revisionSchema>;

/** The hash of a revision: over the whole record without `hash`, so it stands for one revision of one draft. */
export function revisionHash(revision: Omit<DraftRevision, "hash"> & { readonly hash?: string }): string {
  const { hash: _hash, ...rest } = revision;
  return digestOf(rest);
}

export const DRAFT_STATES = ["draft", "in-review", "approved", "published", "abandoned"] as const;
export type DraftState = (typeof DRAFT_STATES)[number];

/** Every move of SPEC "Draft states": the states each state may move to. Who may make a move, and what must hold first, is the code's that makes it. */
export const DRAFT_MOVES: Readonly<Record<DraftState, readonly DraftState[]>> = {
  draft: ["in-review", "abandoned"],
  "in-review": ["draft", "approved", "abandoned"],
  approved: ["draft", "published", "abandoned"],
  published: [],
  abandoned: [],
};

/** Whether a draft may move from one state to the other. */
export function canMove(from: DraftState, to: DraftState): boolean {
  return DRAFT_MOVES[from].includes(to);
}

/** The owner's approval of one revision, with the passkey signature that proves it. Whether it still counts is `approvalStanding`'s to say. */
export const approvalSchema = z.strictObject({
  revision: number,
  hash,
  at: time,
  signature: z.strictObject({ credentialId: z.string(), nonce: z.string(), assertion: z.record(z.string(), z.unknown()) }),
});
export type DraftApproval = z.infer<typeof approvalSchema>;

/** Why the owner sent a draft back: any lines, kept as given. */
export const reasonSchema = text(4_000).refine((value) => value.trim() !== "", "must not be empty");

const returnSchema = z.strictObject({ revision: number, hash, at: time, reason: reasonSchema });

export const draftSchema = z
  .strictObject({
    version: z.literal(DRAFT_VERSION),
    id: z.string().regex(DRAFT_ID, "must be a draft id"),
    createdAt: time,
    state: z.enum(DRAFT_STATES),
    stateAt: time,
    stateBy: z.discriminatedUnion("kind", [owner, session, z.strictObject({ kind: z.literal("klyro") })], "must be the owner, a session or Klyro"),
    revisions: z
      .array(z.strictObject({ number, hash, author: authorSchema, at: time, summary: summarySchema }))
      .min(1)
      .max(MAX_REVISIONS)
      .refine((entries) => entries.every((entry, index) => entry.number === index + 1), "must count up from 1"),
    /** Oldest first; no entry is ever changed or removed. */
    approvals: z.array(approvalSchema).default([]),
    /** Each time the owner sent the draft back, oldest first. */
    returns: z.array(returnSchema).default([]),
  })
  .refine((draft) => draft.stateBy.kind !== "klyro" || draft.state === "published", { path: ["stateBy"], message: "may be Klyro only in the state published" });

/** `draft.json`: a draft's state, the list of its revisions, and the owner's approvals and returns. */
export type Draft = z.infer<typeof draftSchema>;
export type DraftEntry = Draft["revisions"][number];

/** The most problems one message lists. */
const MAX_PROBLEMS = 20;

/**
 * What a schema refused, one line each: the field's path and the rule, never
 * a value and never an unknown key's name. `root` stands for the empty path.
 */
export function schemaProblems(error: z.ZodError, root: string): string[] {
  const lines = error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : root;
    return `${where}: ${issue.code === "unrecognized_keys" ? "unknown key" : issue.message}`;
  });
  return lines.length <= MAX_PROBLEMS ? lines : [...lines.slice(0, MAX_PROBLEMS), `and ${lines.length - MAX_PROBLEMS} more`];
}
