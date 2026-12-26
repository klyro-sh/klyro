import { type CheckDeps, type CheckResult, checkRevision, passed } from "./check.js";
import type { Draft, DraftAuthor } from "./model.js";
import { checkBy, DraftError, type DraftStore } from "./store.js";

export interface ReviewDeps extends CheckDeps {
  readonly store: DraftStore;
}

/**
 * Checks the newest revision and, when it passes, moves the draft to
 * `in-review`; otherwise it writes nothing. The owner and a session may both
 * ask. The caller makes sure that the one who asks is who `by` says.
 */
export async function requestReview(id: string, input: { readonly by: DraftAuthor }, deps: ReviewDeps): Promise<{ draft: Draft; result: CheckResult }> {
  const { by } = checkBy(input);
  const draft = await deps.store.get(id);
  if (draft.state !== "draft") throw new DraftError(`draft ${id} is ${draft.state}; Klyro checks and reviews only one in the state draft`);
  // Outside the store's lock: the check starts programs.
  const result = await checkRevision(await deps.store.revision(id), deps);
  if (!passed(result)) return { draft, result };
  return { draft: await deps.store.toReview(id, { by, hash: result.hash }), result };
}
