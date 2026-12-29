/**
 * What Klyro says about its sign-in to the code host, and the words it uses.
 * src/github/sign-in.ts judges it for GitHub. This file imports nothing of
 * Node, so the browser bundle can use it.
 */

/** Where Klyro's own token comes from: a variable, by name, or the sign-in of the GitHub CLI. Never the token. */
export const SIGN_IN_SOURCES = ["GITHUB_TOKEN", "GH_TOKEN", "gh-cli"] as const;
export type SignInSource = (typeof SIGN_IN_SOURCES)[number];

/** Klyro's own sign-in: `refused` when the host does not take it, `missing` with no CLI and no variable. */
export const CODE_HOST_SIGN_IN_STATES = ["ok", "refused", "signed-out", "missing", "cannot-say"] as const;
export type CodeHostSignInState = (typeof CODE_HOST_SIGN_IN_STATES)[number];

/** Whether a session has a sign-in, which is only ever the CLI's. */
export const SESSIONS_SIGN_IN = ["yes", "no", "unknown"] as const;
export type SessionsSignIn = (typeof SESSIONS_SIGN_IN)[number];

export interface CodeHostSignIn {
  readonly provider: "github";
  readonly uses: SignInSource | null;
  readonly state: CodeHostSignInState;
  /** The login the host names; only with `ok`. */
  readonly account: string | null;
  readonly sessions: SessionsSignIn;
  /** What the owner types in a terminal to repair it. */
  readonly command: string | null;
  /** A fixed text, safe to print: nothing in it comes from the CLI or the host. */
  readonly sentence: string;
  /** Where to get the CLI; only when it is not installed. */
  readonly installHint: string | null;
}

/** What `GET /admin/code-host` answers. */
export interface CodeHostView {
  readonly signIn: CodeHostSignIn;
}
