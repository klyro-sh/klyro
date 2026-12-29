// What Klyro says about a ticket's priority, in the terminal and on the page. It imports nothing from node, so the web app uses it too.
import { formatTicketRef, type TicketRef } from "../refs.js";

const unreadText = (unread: number) => `${unread} blocker${unread === 1 ? "" : "s"} Klyro cannot read`;

/** Why a prioritized ticket does not start yet, naming its open blockers and counting those Klyro cannot read; undefined when it has none. */
export function blockersText(open: readonly string[], unread: number): string | undefined {
  if (open.length === 0) return unread > 0 ? `It cannot start: it has ${unreadText(unread)}.` : undefined;
  const more = unread > 0 ? ` It also has ${unreadText(unread)}.` : "";
  return `It cannot start before ${open.join(", ")} close.${more}`;
}

/** The same for a ticket on hold, whose work may be finished: it does not say that it cannot start. */
export function heldBlockersText(open: readonly string[], unread: number): string | undefined {
  if (open.length === 0) return unread > 0 ? `It has ${unreadText(unread)}.` : undefined;
  const names = open.length > 1 ? `${open.slice(0, -1).join(", ")} and ${open.at(-1)}` : open[0];
  const more = unread > 0 ? ` It also has ${unreadText(unread)}.` : "";
  return `It waits for ${names} to close.${more}`;
}

/** What `klyro ticket priority` and the page say after a ticket's priority was set. */
export function priorityText(ref: TicketRef, on: boolean, result: { readonly changed: boolean; readonly openBlockers: readonly TicketRef[]; readonly blockersUnread: number }): string {
  const issue = formatTicketRef(ref);
  if (!on) return result.changed ? `${issue} is no longer prioritized.` : `${issue} was not prioritized.`;
  const said = result.changed ? `${issue} is prioritized.` : `${issue} was already prioritized.`;
  const waits = blockersText(result.openBlockers.map(formatTicketRef), result.blockersUnread);
  return waits === undefined ? said : `${said} ${waits}`;
}
