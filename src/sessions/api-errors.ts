/**
 * Klyro's words for an API error that ended a turn, and what Klyro does about
 * each. Each runtime maps its own error codes to these words (Claude Code's
 * StopFailure codes: `claudeApiError` in src/runtimes/claude-code/hooks.ts,
 * whose codes these words are named after). Klyro stores, shows and sends
 * only these words and texts, never the error's own text, which could hold a
 * secret or instructions.
 */

export type ApiErrorGroup = "retried" | "owner" | "not-retried";

interface ApiErrorInfo {
  readonly group: ApiErrorGroup;
  /** What ended the turn, for the owner, the manager and the session itself. */
  readonly what: string;
}

const LOGIN: ApiErrorInfo = { group: "owner", what: "a login problem" };
const ACCOUNT: ApiErrorInfo = { group: "owner", what: "an account or billing problem" };
const OVERLOAD: ApiErrorInfo = { group: "retried", what: "a server error or overload" };

/** `overloaded` and `verification_required` are not in the hook's documentation, but Claude Code names them. */
export const API_ERRORS = {
  server_error: OVERLOAD,
  overloaded: OVERLOAD,
  rate_limit: { group: "retried", what: "a rate limit" },
  unknown: { group: "retried", what: "an unknown API error" },
  authentication_failed: LOGIN,
  oauth_org_not_allowed: LOGIN,
  cloud_credential_error: LOGIN,
  verification_required: LOGIN,
  account_on_hold: ACCOUNT,
  billing_error: ACCOUNT,
  invalid_request: { group: "not-retried", what: "a request the API refused" },
  model_not_found: { group: "not-retried", what: "a model the API does not know" },
  max_output_tokens: { group: "not-retried", what: "the output token limit" },
  other: { group: "not-retried", what: "an API error" },
} as const satisfies Readonly<Record<string, ApiErrorInfo>>;

export type ApiErrorWord = keyof typeof API_ERRORS;
/** Whether signing the runtime in again may clear the error. */
export function isLoginError(word: ApiErrorWord | undefined): boolean {
  return word !== undefined && API_ERRORS[word] === LOGIN;
}

/** The words a session that stopped on a login problem shows as its detail. */
export const LOGIN_PROBLEM = LOGIN.what;

export const API_ERROR_WORDS = Object.keys(API_ERRORS) as [ApiErrorWord, ...ApiErrorWord[]];
