/** Where a ticket stands. Its tracker marks exactly one status on it (SPEC "GitHub model"). */
export const STATUSES = ["new", "ready", "working", "review", "held", "done"] as const;
export type TicketStatus = (typeof STATUSES)[number];

export function isTicketStatus(value: string): value is TicketStatus {
  return (STATUSES as readonly string[]).includes(value);
}

export interface ReadStatus {
  readonly status: TicketStatus;
  /** Set when the labels do not say one clear status, so the owner can fix them. */
  readonly problem?: string;
}
