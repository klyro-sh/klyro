/** What a signal can be about; each kind's threshold is in ./signals.ts. It imports nothing, so the web app can load it. */
export const SIGNAL_KINDS = ["approved-not-merged", "conflicted-often", "holds-up-many", "many-review-rounds"] as const;
export type SignalKind = (typeof SIGNAL_KINDS)[number];
