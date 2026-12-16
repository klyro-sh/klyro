/**
 * The budget guard's share limits, in percent: the config schema
 * (`github.budgetGuardPercent`) and the guard hook's JSON.parse-only fallback
 * (src/github/budget-guard.ts) both take them from here. No imports, so the
 * config schema loads nothing else for them.
 */

/** The guard's default share. */
export const DEFAULT_GUARD_PERCENT = 20;
/** The highest share the setting takes. */
export const MAX_GUARD_PERCENT = 50;
