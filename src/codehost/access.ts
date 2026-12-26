import type { Runner, RunResult } from "../exec.js";
import type { ChangeRef, ProviderId } from "../refs.js";
import { githubRepoAccess } from "../github/repo-access.js";

/** Whether the owner's sign-in may push to a repo. `not-found`: the repo does not exist, or the sign-in cannot see it. `unknown`: the host's CLI could not say. */
export type PushAccess = "yes" | "no" | "not-found" | "unknown";

/**
 * Whether the owner's sign-in may read a repo, in the words of `PushAccess`, and who else can see it. `private` is
 * everything short of public. What the host's CLI could not say is `unknown`.
 */
export interface ReadAccess {
  readonly access: PushAccess;
  readonly visibility: "public" | "private" | "unknown";
}

/**
 * How Klyro reaches a code host's repos outside its API: the host's CLI, the
 * git credentials and URLs for clones and fetches, the push- and read-access
 * checks and the CLI's sign-in. Unlike `CodeHost`, it needs no sign-in to build.
 */
export interface RepoAccess {
  readonly provider: ProviderId;
  /** The host's CLI: its program, the argument that prints its version, its Homebrew formula and where to get it. */
  readonly cli: { readonly program: string; readonly versionArg: string; readonly brew: string; readonly installHint: string };
  /** git `-c` options that make a call use only the host's credentials, whatever helper a repo config names. */
  readonly gitCredentials: readonly string[];
  /** The HTTPS URL git fetches and pushes `owner/repo` with. */
  remoteUrl(owner: string, repo: string): string;
  /** The HTTPS URL of the host's repo that `origin` names; throws when origin is not this host's repo. */
  originUrl(origin: string): string;
  /** The hosts a worker's sandboxed commands may reach for this code host. */
  readonly sandboxHosts: readonly string[];
  /** The host's repo that `origin` names, or undefined when origin is any other host's. */
  originRepo(origin: string): { owner: string; repo: string } | undefined;
  /** The change (pull request) `number` of the host's repo `owner/repo`. */
  change(owner: string, repo: string, number: number): ChangeRef;
  /** The host's page for commit `sha` of `owner/repo`; throws on a name or a commit id the host would refuse. */
  commitUrl(owner: string, repo: string, sha: string): string;
  /** Clones `owner/repo` into `dir` with the host's CLI. */
  clone(run: Runner, owner: string, repo: string, dir: string): Promise<RunResult>;
  /**
   * Makes a shallow checkout of the default branch of `owner/repo` in `dir`, an empty folder, to read: git over HTTPS
   * with `gitCredentials`, and no symlink, hook, template, submodule, tag or LFS file.
   */
  checkout(run: Runner, owner: string, repo: string, dir: string): Promise<RunResult>;
  /** What the host's CLI says about the owner's push access to `repo` (`owner/repo`). */
  pushAccess(run: Runner, repo: string): Promise<PushAccess>;
  /** What the host's CLI says, in one call, about the owner's read access to `repo` (`owner/repo`) and its visibility. */
  readAccess(run: Runner, repo: string): Promise<ReadAccess>;
  /** Whether `pushAccess` is `yes`; false when the CLI cannot say. */
  canPush(run: Runner, repo: string): Promise<boolean>;
  /** Whether the host's CLI is signed in. */
  signedIn(run: Runner): Promise<boolean>;
  /** Runs the CLI's sign-in attached to the terminal, and resolves with its exit code. */
  signIn(interactive: (program: string, args: readonly string[]) => Promise<number>): Promise<number>;
}

/** One repo access per provider id. */
export const repoAccess: Readonly<Record<ProviderId, RepoAccess>> = { github: githubRepoAccess };
