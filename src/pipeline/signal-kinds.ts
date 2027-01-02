/** The kinds about the computer Klyro runs on: a signal of one names no ticket, track or pull request. */
export const COMPUTER_KINDS = ["low-memory", "low-disk", "overloaded"] as const;
export type ComputerKind = (typeof COMPUTER_KINDS)[number];

/** What a signal can be about; each kind's threshold is in ./signals.ts. It imports nothing, so the web app can load it. */
export const SIGNAL_KINDS = ["approved-not-merged", "conflicted-often", "holds-up-many", "many-review-rounds", ...COMPUTER_KINDS, "usage-running-out"] as const;
export type SignalKind = (typeof SIGNAL_KINDS)[number];
