// What Klyro says about a ticket's priority, in the terminal and on the page. It imports nothing, so the web app uses it too.

/** Why a prioritized ticket does not start yet, naming its open blockers and counting those Klyro cannot read; undefined when it has none. */
export function blockersText(open: readonly string[], unread: number): string | undefined {
  const count = `${unread} blocker${unread === 1 ? "" : "s"} Klyro cannot read`;
  if (open.length === 0) return unread > 0 ? `It cannot start: it has ${count}.` : undefined;
  const more = unread > 0 ? ` It also has ${count}.` : "";
  return `It cannot start before ${open.join(", ")} close.${more}`;
}

/** What `klyro ticket priority` and the page say after a ticket's priority was set. */
export function priorityText(issue: string, on: boolean, result: { readonly changed: boolean; readonly openBlockers: readonly string[]; readonly blockersUnread: number }): string {
  if (!on) return result.changed ? `${issue} is no longer prioritized.` : `${issue} was not prioritized.`;
  const said = result.changed ? `${issue} is prioritized.` : `${issue} was already prioritized.`;
  const waits = blockersText(result.openBlockers, result.blockersUnread);
  return waits === undefined ? said : `${said} ${waits}`;
}
