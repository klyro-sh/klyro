import { formatTicketRef, type TicketRef } from "../refs.js";
import { Refusal } from "../refusal.js";

/** What every tracker's `addBlocker` refuses, and how it settles a write that failed. */

export function blocksItself(ticket: TicketRef): Refusal {
  return new Refusal(`${formatTicketRef(ticket)} cannot block itself`);
}

export function blockedTheOtherWay(ticket: TicketRef, blocker: TicketRef): Refusal {
  const name = formatTicketRef(ticket);
  return new Refusal(`${formatTicketRef(blocker)} is itself blocked by ${name}, so it cannot block ${name}; remove that link on the tracker's page first`);
}

/** Sends the write. When it fails, `isThere` reads the links again: a link that is there counts as written, and anything else throws the write's own error. */
export async function writeLink(write: () => Promise<unknown>, isThere: () => Promise<boolean>): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (!(await isThere().catch(() => false))) throw error;
  }
}
