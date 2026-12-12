/**
 * What Claude Code's StopFailure hook calls an API error, and what Klyro does
 * about each. Klyro stores, shows and sends only these words and texts, never
 * the error's own text, which could hold a secret or instructions.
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
export const API_ERROR_WORDS = Object.keys(API_ERRORS) as [ApiErrorWord, ...ApiErrorWord[]];

/** The hook's `error` as one of Klyro's words: `unknown` when it is missing, `other` when Klyro does not know it. */
export function apiErrorWord(error: unknown): ApiErrorWord {
  if (typeof error !== "string") return "unknown";
  return API_ERROR_WORDS.find((word) => word === error) ?? "other";
}
