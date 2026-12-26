import { isClerkCloseQuestion, isClerkFindingQuestion, isTrustDecision, type PublicDecision } from "../decisions/model.js";
import { isAnyClerkMergeQuestion } from "../pipeline/clerk.js";

/**
 * Starts a clerk run when the owner answers the clerk's merge question, a
 * held-finding question, the question to close a finished track or a trust decision on the page (local or over
 * Tailscale, both call it after an answer), so the merge, the accept or fix,
 * or the folder-trust answer does not wait for the next
 * scheduled run. The clerk checks the answer, its signature and the PR or the
 * session itself, as on every run. One run
 * at a time: an answer given during a run gets one more run after it. A
 * failed run, or one that finds the scheduled clerk busy, leaves the answer to
 * the next scheduled run.
 */
export function clerkAfterMergeAnswer(run: () => Promise<unknown>, log: (line: string) => void): (decision: PublicDecision) => void {
  let running = false;
  let again = false;
  const start = async (): Promise<void> => {
    running = true;
    try {
      do {
        again = false;
        await run().catch((error: unknown) => log(`The clerk run after a merge answer failed: ${error instanceof Error ? error.message : String(error)}`));
      } while (again);
    } finally {
      running = false;
    }
  };
  return (decision) => {
    if (!isAnyClerkMergeQuestion(decision) && !isTrustDecision(decision) && !isClerkFindingQuestion(decision) && !isClerkCloseQuestion(decision)) return;
    if (running) again = true;
    else void start();
  };
}
