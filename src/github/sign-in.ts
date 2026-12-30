import type { After } from "../clock.js";
import { NotSignedInError } from "../codehost/codehost.js";
import type { CodeHostSignIn, SessionsSignIn } from "../codehost/sign-in-row.js";
import type { Runner } from "../exec.js";
import type { Env } from "../paths.js";
import { Refusal } from "../refusal.js";
import type { SignInPlan } from "../runtimes/sign-in.js";
import { type GhSignIn, ghSignIn, type GitHubCredentials, GitHubCodeHost, tokenVariable } from "./codehost.js";
import { githubRepoAccess } from "./repo-access.js";

/** Signs `gh` in, where no token variable is set. */
export const GH_LOGIN_COMMAND = "gh auth login";
/** Signs `gh` in where a token variable is set: `gh` refuses to while it sees one. */
export const GH_LOGIN_COMMAND_NO_VARIABLES = "env -u GITHUB_TOKEN -u GH_TOKEN gh auth login";

/** GitHub's answer to the one read counts as none after this long. */
const VIEWER_TIMEOUT_MS = 10_000;

export interface GitHubSignInDeps {
  readonly env: Env;
  readonly run: Runner;
  /** Makes the credentials of the moment, as `obtainCredentials` does; its client must neither warn nor wait. */
  readonly credentials: () => Promise<GitHubCredentials>;
  readonly after: After;
}

type Taken = { readonly state: "ok"; readonly account: string } | { readonly state: "refused" | "cannot-say"; readonly account: null };
const CANNOT_SAY: Taken = { state: "cannot-say", account: null };

/**
 * Which sign-in Klyro uses for GitHub, whether GitHub takes it, and whether
 * sessions have one. It never throws, and no text of `gh` or of GitHub but
 * the account's login is in its answer.
 */
export async function githubSignIn(deps: GitHubSignInDeps): Promise<CodeHostSignIn> {
  const variable = tokenVariable(deps.env);
  // A run that throws says nothing about the sign-in, as one that ends too late.
  const asked = ghSignIn(deps.env, deps.run).catch((): GhSignIn => "timed-out");
  if (variable === undefined) return withoutVariable(deps, await asked);
  const [gh, answer] = await Promise.all([asked, askGitHub(deps)]);
  // With a variable set, credentials are always found.
  const taken = answer === "signed-out" ? CANNOT_SAY : answer;
  return {
    provider: "github",
    uses: variable,
    ...taken,
    sessions: SESSIONS[gh],
    command: gh === "signed-out" ? GH_LOGIN_COMMAND_NO_VARIABLES : null,
    sentence: `${variableSentence(variable, taken.state)} ${sessionsSentence(variable, gh)}`,
    installHint: hintFor(gh),
  };
}

/**
 * What the localhost page starts when `githubSignIn` names a command (SPEC
 * "API", Sign-in terminal): one program for both commands, since `signInEnv`
 * takes the token variables away from every sign-in. The command the owner sees
 * comes back with it, never null. Throws a `Refusal` when the answer names none.
 */
export function githubSignInPlan({ command, uses, sentence, installHint }: CodeHostSignIn): { readonly plan: SignInPlan; readonly command: string } {
  if (command === null) throw new Refusal(`there is no sign-in to run: ${sentence}${installHint === null ? "" : ` To get it: ${installHint}`}`);
  const klyroToo = uses === null || uses === "gh-cli";
  const plan = {
    program: "gh",
    args: ["auth", "login"],
    env: {},
    folder: null,
    sentence: klyroToo ? "This signs gh in to GitHub, for Klyro's sessions and for Klyro itself." : `This signs gh in to GitHub for Klyro's sessions. Klyro itself keeps using ${uses}.`,
  };
  return { plan, command };
}

async function withoutVariable(deps: GitHubSignInDeps, first: GhSignIn): Promise<CodeHostSignIn> {
  // `obtainCredentials` starts `gh` a second time, on purpose: it alone reads the token and makes the client,
  // and `ghSignIn` hands out only the state. A sign-out between the two is `signed-out`.
  const taken = first === "signed-in" ? await askGitHub(deps) : first;
  const none = { provider: "github", uses: null, account: null, command: null, installHint: hintFor(first) } as const;
  switch (taken) {
    case "signed-out":
      return { ...none, state: "signed-out", sessions: "no", command: GH_LOGIN_COMMAND, sentence: "gh is signed out, so neither Klyro nor its sessions can use GitHub." };
    case "not-installed":
      return { ...none, state: "missing", sessions: "no", sentence: "gh is not installed, so neither Klyro nor its sessions can use GitHub." };
    case "timed-out":
      return { ...none, state: "cannot-say", sessions: "unknown", sentence: "gh did not answer in time. Check again." };
    default: {
      const refused = taken.state === "refused";
      return { ...none, uses: "gh-cli", ...taken, sessions: refused ? "no" : "yes", command: refused ? GH_LOGIN_COMMAND : null, sentence: GH_SENTENCES[taken.state] };
    }
  }
}

/** One read of the signed-in login, without retries; `signed-out` when there were no credentials after all. */
async function askGitHub(deps: GitHubSignInDeps): Promise<Taken | "signed-out"> {
  let credentials: GitHubCredentials;
  try {
    credentials = await deps.credentials();
  } catch (error) {
    return error instanceof NotSignedInError ? "signed-out" : CANNOT_SAY;
  }
  const limit = new AbortController();
  let cancel = (): void => {};
  // Settles on its own, so an answer that ignores the signal cannot hold the read.
  const late = new Promise<Taken>((resolve) => {
    cancel = deps.after(VIEWER_TIMEOUT_MS, () => {
      resolve(CANNOT_SAY);
      limit.abort();
    });
  });
  const answer = new GitHubCodeHost(credentials.client).viewer({ once: true, signal: limit.signal }).then(
    ({ login }): Taken => (typeof login === "string" && login !== "" ? { state: "ok", account: login } : CANNOT_SAY),
    (error: unknown): Taken => ((error as { status?: unknown } | null)?.status === 401 ? { state: "refused", account: null } : CANNOT_SAY),
  );
  try {
    return await Promise.race([answer, late]);
  } finally {
    cancel();
  }
}

const hintFor = (gh: GhSignIn): string | null => (gh === "not-installed" ? githubRepoAccess.cli.installHint : null);

const SESSIONS: Readonly<Record<GhSignIn, SessionsSignIn>> = { "signed-in": "yes", "signed-out": "no", "not-installed": "no", "timed-out": "unknown" };

const GH_SENTENCES: Readonly<Record<Taken["state"], string>> = {
  ok: "Klyro and its sessions use the sign-in of gh.",
  refused: "GitHub refuses the sign-in of gh. Sign in again.",
  "cannot-say": "gh is signed in, but GitHub gave no clear answer. Check again.",
};

function variableSentence(name: string, state: Taken["state"]): string {
  switch (state) {
    case "ok":
      return `Klyro uses ${name}.`;
    case "refused":
      return `GitHub refuses ${name}. Replace it, or take it away, where Klyro is started.`;
    case "cannot-say":
      return `Klyro uses ${name}, but GitHub gave no clear answer. Check again.`;
  }
}

function sessionsSentence(name: string, gh: GhSignIn): string {
  switch (gh) {
    case "signed-in":
      return "Sessions use the sign-in of gh.";
    case "signed-out":
      return `Sessions do not get ${name}, and gh has no sign-in of its own.`;
    case "not-installed":
      return `Sessions do not get ${name}, and gh is not installed.`;
    case "timed-out":
      return "Whether sessions have a sign-in is not known: gh did not answer in time.";
  }
}
