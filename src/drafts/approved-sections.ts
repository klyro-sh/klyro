/**
 * Whether the approved section of a published ticket still says what the owner
 * approved, and if not, who changed it (SPEC "After publishing"). The edits
 * that changed the section count, not the last edit of the body. Nothing here
 * writes, and no answer holds a text of the ticket.
 */
import { parseTicketRef } from "../refs.js";
import type { BodyEdit, BodyHistory, Tracker } from "../tracker/tracker.js";
import { type ApprovedSection, approvedSection, sameSection } from "./issue-text.js";
import type { PublishedTicket } from "./store.js";

/** Who changed a section: the owner's login, somebody else, or an editor Klyro cannot tell. */
export interface SectionEditor {
  readonly by: "owner" | "other" | "unknown";
  /** Of the edit that decided it, when they are known. */
  readonly login?: string;
  readonly at?: string;
}

export type SectionChange =
  | { readonly kind: "unchanged" }
  /** `section` is the section as it is now. */
  | ({ readonly kind: "changed"; readonly section: ApprovedSection } & SectionEditor);

const UNCHANGED: SectionChange = { kind: "unchanged" };

const isApproved = (section: ApprovedSection, approvedHash: string): boolean => section.kind === "found" && section.hash === approvedHash;

/** Compares the section of a body with the hash approved last. */
export function sectionChange(history: BodyHistory, approvedHash: string): SectionChange {
  const section = approvedSection(history.body);
  return isApproved(section, approvedHash) ? UNCHANGED : { kind: "changed", section, ...editorOf(history, section) };
}

/**
 * Who brought the section to its present state. The way goes back from the
 * newest edit to the first body with another section that Klyro can read, so
 * bodies whose section was none or unclear are passed over: who only repairs a
 * marker is not credited with the text somebody else put between them. An edit
 * between two such bodies counts as a change: its text cannot be compared.
 */
function editorOf({ body, viewer, edits }: BodyHistory, now: ApprovedSection): SectionEditor {
  if (edits[0]?.body !== body) return { by: "unknown" };
  const changes: BodyEdit[] = [];
  let later: { readonly edit: BodyEdit; readonly section: ApprovedSection } | undefined;
  for (const edit of edits) {
    if (edit.body === undefined) return { by: "unknown" };
    const section = approvedSection(edit.body);
    if (later !== undefined && !(section.kind === "found" && sameSection(section, later.section))) changes.push(later.edit);
    if (section.kind === "found" && !sameSection(section, now)) return credit(changes, viewer);
    later = { edit, section };
  }
  return { by: "unknown" };
}

/** The owner when every change is theirs, else the newest one that is not. `changes` is newest first. */
function credit(changes: readonly BodyEdit[], viewer: string): SectionEditor {
  const isOwners = ({ editor }: BodyEdit) => editor?.isUser === true && viewer !== "" && editor.login.toLowerCase() === viewer.toLowerCase();
  const foreign = changes.find((edit) => !isOwners(edit));
  const { editor, at } = foreign ?? changes[0] ?? {};
  return {
    by: editor === undefined ? "unknown" : foreign === undefined ? "owner" : "other",
    ...(editor === undefined ? {} : { login: editor.login }),
    ...(at === undefined ? {} : { at }),
  };
}

/**
 * `sectionChange` for one published ticket. `body` is its body when the caller
 * has read it: the tracker is asked only when that does not have the approved
 * section. An error of the tracker goes to the caller.
 */
export async function checkSection(ticket: Pick<PublishedTicket, "key" | "approvedHash">, tracker: Pick<Tracker, "readBodyHistory">, body?: string): Promise<SectionChange> {
  if (body !== undefined && isApproved(approvedSection(body), ticket.approvedHash)) return UNCHANGED;
  return sectionChange(await tracker.readBodyHistory(parseTicketRef(ticket.key)), ticket.approvedHash);
}
