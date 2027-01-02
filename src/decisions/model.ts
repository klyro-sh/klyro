import { createHash } from "node:crypto";
import { z } from "zod";
import { isRepoName, SECRET_NAME } from "../patterns.js";
import { parseTicketRef, sameTicket } from "../refs.js";
import { RUNTIME_KINDS } from "../runtimes/choices.js";
import { asksAboutSection } from "./section-question-id.js";

/**
 * A question for the owner, posted by a session (or the clerk) instead of
 * asked in chat (SPEC "Decision inbox"). The owner answers it on the inbox
 * page; an answer to an "ask first" decision is signed with a passkey.
 */

/**
 * Risky actions whose answer needs the owner's passkey, unless the track
 * turned signatures off. "trust-folder" is always signed, whatever the track
 * says: trusting a folder lets Claude Code load its project settings and hooks.
 */
export const ASK_FIRST = ["merge", "production", "delete-data", "message-people", "loosen-access", "breaking-changes", "trust-folder"] as const;
export type AskFirst = (typeof ASK_FIRST)[number];

/** How long `klyro decision wait` waits by default: 12 hours, since the owner may answer only the next morning. */
export const DECISION_WAIT_MINUTES = 12 * 60;

export const DECISION_ID = /^[a-z0-9][a-z0-9._-]{0,119}$/;
/** An option id; the MCP server returns one that matches it unescaped. */
export const OPTION_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The most evidence facts one decision holds. */
export const MAX_EVIDENCE = 12;
/** The longest one evidence fact may be, in UTF-16 code units. */
export const MAX_FACT = 1000;

const issueRef = z.string().refine(
  (text) => {
    try {
      parseTicketRef(text);
      return true;
    } catch {
      return false;
    }
  },
  { message: "must be owner/repo#number" },
);

/** Whether two texts name the same issue or pull request; false when either is no ref. */
function sameIssueRef(a: string, b: string): boolean {
  try {
    return sameTicket(parseTicketRef(a), parseTicketRef(b));
  } catch {
    return false;
  }
}

/** What the id of a merge question about a pull request of the triage starts with. */
export const TRIAGE_QUESTION_PREFIX = "merge-triage-";

/** What the id of a worker's request for a secret starts with (src/sessions/need-secret.ts). */
export const SECRET_REQUEST_PREFIX = "secret-request-";
/** The longest host a worker asks a secret for, so that the question always shows it whole. */
export const MAX_REQUEST_HOST = 100;
/** The option of such a request that says the owner stored the value and signed the entry. */
export const SECRET_ADDED = "added";

/** Whether the owner added the secret of this request and the clerk has not acted on it yet (src/pipeline/secret-answers.ts). */
export function unactedSecretAnswer(decision: Decision | undefined): boolean {
  return decision?.status === "answered" && decision.posted.secretRequest !== undefined && decision.answer?.chosen === SECRET_ADDED && decision.acted === undefined;
}

const text = (max: number) => z.string().trim().min(1).max(max);

/** The session a trust-folder decision is about: the folder Claude Code asks to trust, and the exact session instance. */
export const trustSchema = z.strictObject({
  /** The tmux session name. */
  session: text(120),
  role: z.enum(["worker", "manager"]),
  /** An absolute path. */
  folder: z.string().min(1).max(4096).refine((path) => path.startsWith("/"), { message: "must be an absolute path" }),
  /** The session record's start time. */
  startedAt: z.iso.datetime(),
});
export type TrustTarget = z.infer<typeof trustSchema>;

/** The option of a standing folder-trust approval by which the owner declines it. */
export const REPO_TRUST_ASK_EACH_TIME = "ask-each-time";

/** The repository a standing folder-trust approval covers, and when it ends (SPEC "Decision inbox"). */
export const repoTrustSchema = z.strictObject({
  /** `owner/repo` in lower case. */
  repo: z.string().refine((repo) => isRepoName(repo) && repo === repo.toLowerCase(), { message: "must be owner/repo in lower case" }),
  expiresAt: z.iso.datetime(),
  /** The runtime kinds of the workers it covers. No default: without it the approval covers Claude Code alone, as the text its owner signed says. */
  runtimes: z
    .array(z.enum(RUNTIME_KINDS))
    .min(1)
    .refine((kinds) => new Set(kinds).size === kinds.length, "names a runtime twice")
    .optional(),
});
export type RepoTrust = z.infer<typeof repoTrustSchema>;

/** The secret a worker asks for, and the one host it wants to send it to. */
export const secretRequestSchema = z.strictObject({
  secret: z.string().regex(SECRET_NAME),
  host: z.string().max(MAX_REQUEST_HOST).regex(/^[a-z0-9.-]+$/),
});
export type SecretRequest = z.infer<typeof secretRequestSchema>;

export const optionSchema = z.strictObject({
  id: z.string().regex(OPTION_ID, "use lowercase letters, digits and dashes"),
  label: text(120).refine((label) => !/^option\s*[a-z0-9]?$/i.test(label), { message: 'say what the option does, not "Option A"' }),
  /** What happens if the owner picks it. */
  effect: text(2000),
  /** A concrete example of the result. */
  example: text(2000),
});

export const postSchema = z
  .strictObject({
    id: z.string().regex(DECISION_ID, "use lowercase letters, digits, dots, dashes and underscores").optional(),
    /** The track the decision belongs to; its manager hears the answer. */
    track: issueRef,
    ticket: issueRef.optional(),
    pr: issueRef.optional(),
    /** Who asks: a session name, or "clerk". */
    session: text(120),
    kind: z.enum(["decision", "approval"]).default("decision"),
    question: text(300),
    /** Why the owner has to decide this, and not the session. */
    why: text(2000),
    /** What the session checked, each fact with where it comes from. */
    evidence: z.array(z.strictObject({ fact: text(MAX_FACT), source: text(500) })).min(1).max(MAX_EVIDENCE),
    options: z.array(optionSchema).min(2).max(3),
    recommended: z.string(),
    recommendedBecause: text(2000),
    /** What the session does while it waits. */
    meanwhile: text(1000),
    askFirst: z.enum(ASK_FIRST).optional(),
    /** A second agent that never sees the recommendation picks too, and both picks are shown. */
    important: z.boolean().default(false),
    /** Only on a "trust-folder" decision, which only Klyro's clerk posts. */
    trust: trustSchema.optional(),
    /** Only on a standing folder-trust approval, which only `klyro repo-trust ask` posts. */
    repoTrust: repoTrustSchema.optional(),
    /** Only on the merge question for a pull request of the triage, which is on no track and which only Klyro's clerk posts: `track` is then the pull request's own ref. */
    triage: z.literal(true).optional(),
    /** Only on a worker's request for a secret, which only `klyro worker need-secret` posts. */
    secretRequest: secretRequestSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.trust !== undefined) !== (value.askFirst === "trust-folder")) {
      ctx.addIssue({ code: "custom", path: ["trust"], message: 'trust is given exactly when askFirst is "trust-folder"' });
    }
    if (value.trust !== undefined) {
      if (value.session !== "clerk") ctx.addIssue({ code: "custom", path: ["session"], message: 'a trust-folder decision is posted by "clerk"' });
      if (value.id?.startsWith("trust-") !== true) ctx.addIssue({ code: "custom", path: ["id"], message: 'a trust-folder decision has an id that starts with "trust-"' });
    }
    if (value.repoTrust !== undefined) {
      if (value.askFirst !== "loosen-access") ctx.addIssue({ code: "custom", path: ["askFirst"], message: 'a repo-trust decision asks before "loosen-access"' });
      if (value.session !== "clerk") ctx.addIssue({ code: "custom", path: ["session"], message: 'a repo-trust decision is posted by "clerk"' });
      if (value.id?.startsWith("repo-trust-") !== true) ctx.addIssue({ code: "custom", path: ["id"], message: 'a repo-trust decision has an id that starts with "repo-trust-"' });
      if (value.ticket !== undefined) ctx.addIssue({ code: "custom", path: ["ticket"], message: "a repo-trust decision names no ticket" });
      if (value.pr !== undefined) ctx.addIssue({ code: "custom", path: ["pr"], message: "a repo-trust decision names no pr" });
    } else if (value.id?.startsWith("repo-trust-") === true) {
      ctx.addIssue({ code: "custom", path: ["repoTrust"], message: 'a decision whose id starts with "repo-trust-" has repoTrust' });
    }
    if (value.triage === true) {
      if (value.session !== "clerk") ctx.addIssue({ code: "custom", path: ["session"], message: 'a triage decision is posted by "clerk"' });
      if (value.kind !== "approval") ctx.addIssue({ code: "custom", path: ["kind"], message: 'a triage decision is an "approval"' });
      if (value.askFirst !== "merge") ctx.addIssue({ code: "custom", path: ["askFirst"], message: 'a triage decision asks before "merge"' });
      if (value.id?.startsWith(TRIAGE_QUESTION_PREFIX) !== true) ctx.addIssue({ code: "custom", path: ["id"], message: `a triage decision has an id that starts with "${TRIAGE_QUESTION_PREFIX}"` });
      if (value.ticket !== undefined) ctx.addIssue({ code: "custom", path: ["ticket"], message: "a triage decision names no ticket" });
      if (value.pr === undefined) ctx.addIssue({ code: "custom", path: ["pr"], message: "a triage decision names its pr" });
      else if (!sameIssueRef(value.track, value.pr)) ctx.addIssue({ code: "custom", path: ["track"], message: "the track of a triage decision is its pr" });
    } else if (value.id?.startsWith(TRIAGE_QUESTION_PREFIX) === true) {
      ctx.addIssue({ code: "custom", path: ["triage"], message: `a decision whose id starts with "${TRIAGE_QUESTION_PREFIX}" has triage` });
    }
    if (value.secretRequest !== undefined) {
      if (value.id?.startsWith(SECRET_REQUEST_PREFIX) !== true) ctx.addIssue({ code: "custom", path: ["id"], message: `a request for a secret has an id that starts with "${SECRET_REQUEST_PREFIX}"` });
      if (value.ticket === undefined) ctx.addIssue({ code: "custom", path: ["ticket"], message: "a request for a secret names its ticket" });
      if (value.askFirst !== undefined) ctx.addIssue({ code: "custom", path: ["askFirst"], message: "a request for a secret has no askFirst: its answer gives no access" });
      if (value.important) ctx.addIssue({ code: "custom", path: ["important"], message: "a request for a secret is not important: no second agent is asked" });
    } else if (value.id?.startsWith(SECRET_REQUEST_PREFIX) === true) {
      ctx.addIssue({ code: "custom", path: ["secretRequest"], message: `a decision whose id starts with "${SECRET_REQUEST_PREFIX}" has secretRequest` });
    }
    const ids = value.options.map((o) => o.id);
    const dup = ids.find((id, i) => ids.indexOf(id) !== i);
    if (dup !== undefined) ctx.addIssue({ code: "custom", path: ["options"], message: `option id "${dup}" appears twice` });
    if (!ids.includes(value.recommended)) {
      ctx.addIssue({ code: "custom", path: ["recommended"], message: `must be one of the option ids: ${ids.join(", ")}` });
    }
  });

export type PostedDecision = z.infer<typeof postSchema> & { readonly id: string };

/** The most trust decisions one batch answer covers. */
export const BATCH_MAX = 20;

const signatureSchema = z.strictObject({
  credentialId: z.string(),
  /** The random part of the challenge; the rest is derived from the decision and the answer. */
  nonce: z.string(),
  /**
   * The WebAuthn assertion as the browser returned it (JSON). For an answer the
   * mobile app signed, `{ scheme: "device-key", counter, signature }`, and then
   * `credentialId` is the id of the app's key (src/decisions/device-answers.ts).
   */
  assertion: z.record(z.string(), z.unknown()),
  /**
   * Set when one signature answered several trust decisions at once: the sorted
   * list of each one's id, digest and the chosen option, as the owner signed it.
   */
  batch: z
    .array(z.strictObject({ id: z.string(), digest: z.string(), chosen: z.string() }))
    .min(1)
    .max(BATCH_MAX)
    .optional(),
});
export type AnswerSignature = z.infer<typeof signatureSchema>;

const blindPickSchema = z.union([
  z.strictObject({ state: z.literal("pending") }),
  z.strictObject({ state: z.literal("done"), picked: z.string(), reason: z.string() }),
  z.strictObject({ state: z.literal("failed"), error: z.string() }),
]);
export type BlindPick = z.infer<typeof blindPickSchema>;

export const decisionSchema = z.strictObject({
  version: z.literal(1),
  status: z.enum(["open", "answered", "withdrawn"]),
  postedAt: z.iso.datetime(),
  /** sha256 of the posted content; an answer and its signature are bound to it. */
  digest: z.string(),
  posted: z.record(z.string(), z.unknown()),
  blindPick: blindPickSchema.optional(),
  answer: z
    .strictObject({
      chosen: z.string(),
      note: z.string(),
      at: z.iso.datetime(),
      by: z.enum(["page", "cli", "remote"]),
      signature: signatureSchema.optional(),
    })
    .optional(),
  /** Set when the asker acted on the answer; the answer cannot change after it. */
  acted: z.strictObject({ chosen: z.string(), at: z.iso.datetime() }).optional(),
  /** `by` is set when Klyro's clerk took back its own question, not the owner: one to close a finished track or about a changed approved section, which it may then ask again, or one about a held finding. */
  withdrawn: z.strictObject({ reason: z.string(), at: z.iso.datetime(), by: z.literal("clerk").optional() }).optional(),
});

/** A decision as the CLI and the API show it. */
export interface PublicDecision extends Omit<z.infer<typeof decisionSchema>, "posted"> {
  readonly posted: PostedDecision;
}

export interface Decision extends PublicDecision {
  /**
   * `posted` exactly as the file holds it, before schema defaults were filled
   * in. Only this is written back, and the digest is checked against it. It
   * lives only in memory: never in the file under this name, nor in output.
   */
  readonly rawPosted: Readonly<Record<string, unknown>>;
}

/** Reads a decision file; throws when it is not one. */
export function parseDecision(value: unknown): Decision {
  const decision = decisionSchema.parse(value);
  const posted = postSchema.parse(decision.posted) as PostedDecision;
  return { ...decision, posted: { ...posted, id: String(decision.posted.id) }, rawPosted: decision.posted };
}

/** The decision as it is shown, without `rawPosted`. */
export function publicDecision(decision: PublicDecision): PublicDecision {
  const { rawPosted: _raw, ...shown } = decision as Decision;
  return shown;
}

/** The decision as its file holds it. */
export function decisionFile(decision: Decision): z.infer<typeof decisionSchema> {
  const { rawPosted, ...rest } = decision;
  return { ...rest, posted: { ...rawPosted } };
}

/** Problems with a decision a session wants to post, one line each. */
export function postProblems(input: unknown): string[] {
  const parsed = postSchema.safeParse(input);
  if (parsed.success) return [];
  return parsed.error.issues.map((issue) => `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`);
}

/** JSON with keys sorted at every level, so equal content always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function digestOf(posted: Readonly<Record<string, unknown>>): string {
  return createHash("sha256").update(canonicalJson(posted)).digest("hex");
}

/** A default id: the UTC minute and the start of the question. */
export function defaultId(question: string, now: Date): string {
  const stamp = now.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  const slug = question
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return `${stamp}-${slug || "decision"}`;
}

/** Whether an answer to this decision needs the owner's passkey. `requireSignature` is what holds for it: its track's switch, or `selfImprovement.requireSignature` for a pull request of the triage. */
export function needsSignature(decision: Pick<Decision, "posted">, requireSignature: boolean): boolean {
  // Trusting a folder weakens a safety check, so it is signed whatever the track's switch says (SPEC "Signed changes").
  if (decision.posted.askFirst === "trust-folder") return true;
  // A standing folder-trust approval lets the clerk trust folders unseen: always signed too.
  if (isRepoTrustDecision(decision)) return true;
  // The clerk's held-finding question posts an accept on GitHub from the owner's login: always signed too.
  if (isClerkFindingQuestion(decision)) return true;
  // A yes to a changed section widens what a worker may build: only the owner's signature gives it.
  if (isSectionQuestion(decision)) return true;
  return decision.posted.askFirst !== undefined && requireSignature;
}

/**
 * Whether this is a merge question: every decision whose id starts with `merge-`, in any case and whoever posted
 * it, since the clerk reads the newest decision of its question's id chain and a session can post the next one.
 * Once the Mac has a passkey, a page's answer to one is signed whatever the track's switch says (SPEC "Step-up").
 * It says nothing about what counts as answered: `needsSignature` does.
 */
export function isMergeQuestion(decision: Pick<Decision, "posted">): boolean {
  return decision.posted.id.toLowerCase().startsWith("merge-");
}

/**
 * Whether the clerk asked this decision: accept a held AI review finding, or
 * have the worker fix it (SPEC "Held review findings")? `Inbox.post` refuses
 * the `finding-` prefix from anyone but the clerk; the session and kind are
 * checked too, for a decision put in the store by hand.
 */
export function isClerkFindingQuestion(decision: Pick<Decision, "posted">): boolean {
  return decision.posted.session === "clerk" && decision.posted.kind === "approval" && decision.posted.id.toLowerCase().startsWith("finding-");
}

/** Whether the clerk asked this decision: may a finished track be closed (src/pipeline/finished-track.ts)? `Inbox.post` keeps the prefix for the clerk. */
export function isClerkCloseQuestion(decision: Pick<Decision, "posted">): boolean {
  return decision.posted.session === "clerk" && decision.posted.kind === "approval" && decision.posted.id.toLowerCase().startsWith("close-track-");
}

/** Whether Klyro's runner asked this decision, about a changed approved section. */
export function isSectionQuestion(decision: Pick<Decision, "posted">): boolean {
  return asksAboutSection(decision.posted);
}

/**
 * Whether this is the clerk's merge question for a pull request of the triage,
 * which is on no track and no ticket. `postSchema` holds the mark to the
 * clerk's session and its id prefix, and `Inbox.post` refuses both from a session.
 */
export function isTriageQuestion(decision: Pick<Decision, "posted">): boolean {
  return decision.posted.triage === true;
}

/** A decision that asks the owner to trust a folder: only Klyro's clerk posts, acts on or withdraws it. */
export function isTrustDecision(decision: Pick<Decision, "posted">): boolean {
  return decision.posted.askFirst === "trust-folder";
}

/** A standing folder-trust approval for one repository: never marked acted on, so the owner can always revoke it. */
export function isRepoTrustDecision(decision: Pick<Decision, "posted">): boolean {
  return decision.posted.repoTrust !== undefined;
}

export function optionLabel(decision: Pick<Decision, "posted">, id: string): string {
  return decision.posted.options.find((o) => o.id === id)?.label ?? id;
}
