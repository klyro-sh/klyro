import { NotSignedInError, SignInTimeoutError } from "../codehost/codehost.js";
import type { Runner } from "../exec.js";
import type { Env } from "../paths.js";

export type TokenSource = "GITHUB_TOKEN" | "GH_TOKEN" | "gh auth token";

export interface ResolvedToken {
  readonly token: string;
  readonly source: TokenSource;
}

export class NoTokenError extends NotSignedInError {
  constructor() {
    super("No GitHub token: set GITHUB_TOKEN, or sign in with `gh auth login`.");
    this.name = "NoTokenError";
  }
}

/** `gh` takes a fraction of a second, but many times that on a busy machine. */
const GH_TIMEOUT_MS = 30_000;

/** `gh` was asked and did not answer in time: the owner may well be signed in. */
export class TokenTimeoutError extends SignInTimeoutError {
  constructor() {
    super(`\`gh auth token\` did not answer within ${GH_TIMEOUT_MS / 1000} seconds`);
    this.name = "TokenTimeoutError";
  }
}

/**
 * Finds a GitHub token: GITHUB_TOKEN, then GH_TOKEN, then the GitHub CLI's
 * stored login. The token itself is never logged or printed; callers show
 * only its source.
 */
export async function resolveToken(env: Env, run: Runner): Promise<ResolvedToken> {
  for (const name of ["GITHUB_TOKEN", "GH_TOKEN"] as const) {
    const value = env[name]?.trim();
    if (value) return { token: value, source: name };
  }
  const result = await run("gh", ["auth", "token"], { timeoutMs: GH_TIMEOUT_MS });
  const token = result.stdout.trim();
  if (result.code === 0 && token !== "") return { token, source: "gh auth token" };
  if (result.code === 124) throw new TokenTimeoutError();
  throw new NoTokenError();
}
