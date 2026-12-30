/**
 * What tells the question about a changed approved section from every other
 * decision. It imports nothing from node, so the web app uses it too.
 */

/** What the id of the question about a changed approved section starts with. */
export const SECTION_QUESTION_PREFIX = "approve-section-";

/**
 * Whether Klyro's runner posted this: may a published ticket be claimed with its approved section as it is now
 * (src/pipeline/section-question.ts)? `Inbox.post` keeps the prefix and the session name for Klyro.
 */
export function asksAboutSection({ session, id }: { readonly session: string; readonly id: string }): boolean {
  return session === "clerk" && id.toLowerCase().startsWith(SECTION_QUESTION_PREFIX);
}
