import { z } from "zod";
import type { CheckResult } from "../drafts/check.js";
import { authorSchema, contentSchema, DRAFT_STATES, MAX_REVISIONS, reasonSchema } from "../drafts/model.js";
import type { DraftView } from "../drafts/service.js";
import { MAX_EDIT_NUMBER } from "../drafts/shared-rules.js";
import type { Assert, Matches } from "./schema-checks.js";
import { webauthnOptionsSchema } from "./schemas.js";
import type { DraftAnswer, DraftChecksAnswer } from "./shared.js";

/** Bodies and answers of the routes under `/drafts` (SPEC "Track Authoring"). A refusal of a body names the field and the rule, never a value. */

const iso = z.string().describe("ISO 8601 time");
const revision = z.number().int().min(1).max(MAX_REVISIONS);
/** Any short text: one that is not the newest revision's hash is refused as that. */
const hash = z.string().min(1).max(64);

export const draftChallengeBody = z.strictObject({ hash }).meta({ id: "DraftChallengeRequest" });
/** Exactly the content the challenge named. Without an assertion the signer refuses it, as it does a wrong one. */
export const draftApproveBody = z.strictObject({ revision, hash, at: z.string().max(40), assertion: z.record(z.string(), z.unknown()).optional() }).meta({ id: "DraftApproveRequest" });
export const draftReturnBody = z.strictObject({ revision, hash, reason: reasonSchema }).meta({ id: "DraftReturnRequest" });

/** The number of a recorded edit of an approved section. */
export const draftSettleBody = z.strictObject({ number: z.number().int().min(1).max(MAX_EDIT_NUMBER) }).meta({ id: "DraftSettleRequest" });

export const draftChallengeSchema = z
  .strictObject({ options: webauthnOptionsSchema, content: z.strictObject({ draft: z.string(), revision, hash, at: iso }) })
  .meta({ id: "DraftChallenge" });

export const draftViewSchema = z
  .strictObject({
    id: z.string(),
    state: z.enum(DRAFT_STATES),
    stateAt: iso,
    revision: z.strictObject({ number: revision, hash, at: iso, author: authorSchema, summary: z.string(), content: contentSchema }),
    approval: z.strictObject({ revision, hash, at: iso, counts: z.boolean(), why: z.string().optional(), changes: z.array(z.string()).optional() }).optional(),
  })
  .meta({ id: "Draft" });

const problems = z.array(z.strictObject({ rule: z.string(), where: z.string(), message: z.string() }));
export const draftChecksSchema = z.strictObject({ draft: z.string(), number: revision, hash, errors: problems, warnings: problems, notRun: problems }).meta({ id: "DraftChecks" });

// Compile-time checks: a schema that no longer matches its type fails `tsc`.
export type DraftSchemaChecks = [
  Assert<Matches<z.infer<typeof draftViewSchema>, DraftView>>,
  Assert<Matches<z.infer<typeof draftChecksSchema>, CheckResult>>,
  // The page's own types, since web/ cannot import src/drafts/.
  Assert<Matches<z.infer<typeof draftViewSchema>, DraftAnswer>>,
  Assert<Matches<z.infer<typeof draftChecksSchema>, DraftChecksAnswer>>,
];
