import { DRAFT_CONTENT_SHAPE, type DraftAnswer } from "../../src/web/shared";
import { ApiError } from "./api";
import type { Failed } from "./failed";
import { visibleReason } from "./visible-text";

export const DRAFT_NOT_APPROVED: Failed = { nothing: "Nothing was approved", unclear: "It is not clear whether the revision was approved" };
export const DRAFT_NOT_SENT_BACK: Failed = { nothing: "The draft was not sent back", unclear: "It is not clear whether the draft was sent back" };

/** Whether a value has every field of the shape, each of the same type, and so has every item of its lists. */
export function hasShape(shape: unknown, value: unknown): boolean {
  if (Array.isArray(shape)) return Array.isArray(value) && value.every((item) => hasShape(shape[0], item));
  if (typeof shape !== "object" || shape === null) return typeof value === typeof shape;
  return typeof value === "object" && value !== null && Object.entries(shape).every(([key, field]) => hasShape(field, (value as Readonly<Record<string, unknown>>)[key]));
}

const REVISION = { number: 0, hash: "", at: "", summary: "", content: DRAFT_CONTENT_SHAPE };
const APPROVAL = { revision: 0, hash: "", at: "", counts: false, why: "", changes: [""] };

/** Whether an answer is one draft, with all that the page shows of it. By hand, since the server's zod schema is not for the browser. */
export function isDraft(data: Partial<DraftAnswer>, id: string): data is DraftAnswer {
  const { revision, approval } = data;
  if (data.id !== id || !hasShape({ state: "", stateAt: "", revision: REVISION }, data)) return false;
  if (!hasShape(revision?.author?.kind === "owner" ? { kind: "" } : { kind: "", session: "" }, revision?.author)) return false;
  // `why` and `changes` may be absent.
  return approval === undefined || hasShape(APPROVAL, { why: "", changes: [], ...approval });
}

/** What a request about a draft that failed says, the server's reason made visible: a refusal did nothing; after a lost answer or a server error nobody knows. */
export function draftFailure(failed: Failed, error: unknown): string {
  const refused = error instanceof ApiError && error.fromKlyro && error.status < 500;
  return `${refused ? failed.nothing : failed.unclear}: ${visibleReason(error)}`;
}
