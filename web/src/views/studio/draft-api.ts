import type { DraftAnswer } from "../../../../src/web/shared";
import { ApiError } from "../../api";
import type { Failed } from "../../run-action";
import { visibleReason } from "../../visible-text";

export const DRAFT_NOT_APPROVED: Failed = { nothing: "Nothing was approved", unclear: "It is not clear whether the revision was approved" };
export const DRAFT_NOT_SENT_BACK: Failed = { nothing: "The draft was not sent back", unclear: "It is not clear whether the draft was sent back" };

/** Whether an answer is one draft, whole enough to be Klyro's own. By hand, since the server's zod schema is not for the browser. */
export function isDraft(data: Partial<DraftAnswer>, id: string): data is DraftAnswer {
  return data.id === id && typeof data.state === "string" && typeof data.revision?.hash === "string" && Array.isArray(data.revision.content?.tickets);
}

/** What a request about a draft that failed says, the server's reason made visible: a refusal did nothing; after a lost answer or a server error nobody knows. */
export function draftFailure(failed: Failed, error: unknown): string {
  const refused = error instanceof ApiError && error.fromKlyro && error.status < 500;
  return `${refused ? failed.nothing : failed.unclear}: ${visibleReason(error)}`;
}
