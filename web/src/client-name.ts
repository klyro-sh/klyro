// With its suffix: test/draft-issue-text.test.ts loads this file under the root tsconfig, which asks for one.
import { escapeUnseen, withoutUnseen } from "./visible-text.js";

/** The client's name with each unseen character as its code point, written as the server writes those it escapes; undefined when nothing of it is visible. */
export function shownName(name: string | undefined): string | undefined {
  if (name === undefined || withoutUnseen(name).trim() === "") return undefined;
  return escapeUnseen(name);
}
