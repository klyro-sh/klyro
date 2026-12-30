/**
 * What Klyro tells the owner of a recorded edit of an approved section (SPEC
 * "After publishing"), in the Inbox and in `klyro draft changes`. Fixed words,
 * the ticket's ref and times only: never a text of the ticket.
 */
import { parseTicketRef, ticketUrl } from "../refs.js";
import type { SectionEdit } from "./store.js";

/** An ISO time to the second, in words a person compares with GitHub's. */
const utc = (iso: string): string => `${new Date(iso).toISOString().slice(0, 19).replace("T", " ")} UTC`;

/** What to do when an edit was not the owner's. */
const NOT_YOURS =
  "If one was not yours, or GitHub no longer has its text: stop the ticket's worker if one runs, put the approved text back, and settle this then.";
const LOOK = "GitHub shows each edit behind \"edited\" above the issue's text: look at every one since the last you know.";

/** The text of the Inbox item. */
export function editText({ key, editedAt }: SectionEdit): string {
  return `The approved section of ${key} was changed with your login, which counts as your approval. This may cover several edits, up to ${utc(editedAt)}. ${LOOK} ${NOT_YOURS}`;
}

/** What `klyro draft changes` prints of the edits that wait. */
export function editLines(edits: readonly SectionEdit[]): string[] {
  if (edits.length === 0) return ["No edit of an approved section waits for you."];
  return [
    ...edits.map(({ draft, number, key, at, editedAt }) => `${draft} ${number}: ${key}, may cover several edits up to ${utc(editedAt)}, recorded ${utc(at)}, ${ticketUrl(parseTicketRef(key))}`),
    `Did you make every one of these edits, with your login? ${LOOK}`,
    NOT_YOURS,
    "Settle one with: klyro draft settle <draft> <number>",
  ];
}

/** What settling one did. */
export function settledText({ edit: { draft, number, key, editedAt }, settled }: { readonly edit: SectionEdit; readonly settled: boolean }): string {
  return settled ? `Settled change ${number} of draft ${draft}: the edits of ${key} up to ${utc(editedAt)}.` : `Change ${number} of draft ${draft} was settled before; nothing was written.`;
}
