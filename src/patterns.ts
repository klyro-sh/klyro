/**
 * Patterns the server and the Settings page both check, each defined once.
 * This file imports nothing, so the browser bundle can use it.
 */

/** A repository as owner/repo, as GitHub names allow. */
export const REPO_NAME = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
/** Whether `text` names a repository as `owner/repo`, as GitHub names allow, with a repo part other than `.` and `..`. */
export function isRepoName(text: string): boolean {
  if (!REPO_NAME.test(text)) return false;
  const repo = text.slice(text.indexOf("/") + 1);
  return repo !== "." && repo !== "..";
}
/** A track or ticket as owner/repo#number. */
export const REPO_NUMBER = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+#[1-9][0-9]*$/;
/** A 24-hour time as HH:MM. */
export const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
