import type { PushAccess, RepoAccess } from "../codehost/access.js";
import type { Runner } from "../exec.js";
import { driverOff, SAFE_GIT_CONFIG, SAFE_GIT_NETWORK, safeGitEnv } from "../sessions/safe-git.js";
import { changeFromParts, parseRepo } from "./refs.js";

/** origin as Klyro may print it: userinfo that can hold a password becomes `***`, control and invisible characters become `?`, and it is cut to 200 characters. */
export function printableOrigin(origin: string): string {
  // A URL with a scheme (`https://`, `ssh://`): everything from `://` up to the last `@` is userinfo.
  const schemeUserinfo = /(:\/\/)[\s\S]*@/;
  // An scp-like `user:pass@host:path`, only when a `:` comes before the `@`, so `git@host:path` stays.
  const scpUserinfo = /^[^\s/@]*:[\s\S]*@/;
  // Exclusive on purpose: on a scheme URL, the scp pattern would also eat `https:`.
  const hidden = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(origin) ? origin.replace(schemeUserinfo, "$1***@") : origin.replace(scpUserinfo, "***@");
  const shown = hidden.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g, "?");
  return shown.length > 200 ? `${shown.slice(0, 200)}\u2026` : shown;
}

/** The lines `gh api` prints for `filter` over `repo`, or why there are none. */
async function askRepo(run: Runner, repo: string, filter: string): Promise<string[] | "not-found" | "unknown"> {
  const result = await run("gh", ["api", `repos/${repo}`, "--jq", filter], { timeoutMs: 30_000 });
  // gh ends its error for a refused request with the status, as in "gh: Not Found (HTTP 404)". Worded otherwise, it counts as unknown.
  if (result.code !== 0) return result.stderr.includes("HTTP 404") ? "not-found" : "unknown";
  return result.stdout.split("\n").map((line) => line.trim());
}

const permission = (answer: string | undefined): PushAccess => (answer === "true" ? "yes" : answer === "false" ? "no" : "unknown");

/** GitHub's repo access: `gh` for clones, the push check and sign-in; git over HTTPS with gh's credentials. */
export const githubRepoAccess: RepoAccess = {
  provider: "github",
  cli: { program: "gh", versionArg: "--version", brew: "gh", installHint: "install the GitHub CLI: https://cli.github.com" },
  /** gh's credentials only, whatever helper a repo config names. */
  gitCredentials: ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"],
  remoteUrl(owner, repo) {
    return `https://github.com/${owner}/${repo}.git`;
  },
  originUrl(origin) {
    const repo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(origin);
    if (repo === null) throw new Error(`origin is ${printableOrigin(origin)}, not a github.com repo; Klyro pushes only to GitHub`);
    return `https://github.com/${repo[1]}/${repo[2]}.git`;
  },
  sandboxHosts: ["github.com", "api.github.com", "codeload.github.com", "*.githubusercontent.com"],
  originRepo(origin) {
    const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(origin.trim());
    return m?.[1] !== undefined && m[2] !== undefined ? { owner: m[1], repo: m[2] } : undefined;
  },
  change(owner, repo, number) {
    return changeFromParts({ owner, repo, number });
  },
  commitUrl(owner, repo, sha) {
    const checked = parseRepo(`${owner}/${repo}`);
    if (checked.owner !== owner || checked.repo !== repo) throw new Error("not a repository name");
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new Error("not a commit id");
    return `https://github.com/${checked.owner}/${checked.repo}/commit/${sha}`;
  },
  clone(run, owner, repo, dir) {
    return run("gh", ["repo", "clone", `${owner}/${repo}`, dir], { timeoutMs: 600_000 });
  },
  async checkout(run, owner, repo, dir) {
    const checked = parseRepo(`${owner}/${repo}`);
    const options = [...SAFE_GIT_CONFIG, ...SAFE_GIT_NETWORK, ...driverOff("filter", "lfs"), ...githubRepoAccess.gitCredentials];
    // No template: the owner's init.templateDir could hold hooks.
    const shape = ["--quiet", "--depth", "1", "--single-branch", "--no-tags", "--no-recurse-submodules", "--template="];
    // After `clone`, so the new repo keeps it: a symlink becomes a plain file that holds its target, and leads no reader out of the checkout.
    const noSymlinks = ["-c", "core.symlinks=false"];
    return run("git", [...options, "clone", ...shape, ...noSymlinks, "--", githubRepoAccess.remoteUrl(checked.owner, checked.repo), dir], { env: safeGitEnv(), timeoutMs: 600_000 });
  },
  async pushAccess(run, repo) {
    const answer = await askRepo(run, repo, ".permissions.push");
    return typeof answer === "string" ? answer : permission(answer[0]);
  },
  async readAccess(run, repo) {
    // One line each, in this order; gh prints an empty line for a null.
    const answer = await askRepo(run, repo, ".permissions.pull, .visibility");
    if (typeof answer === "string") return { access: answer, visibility: "unknown" };
    const [pull, visibility] = answer;
    // An internal repo is open to its enterprise only.
    return { access: permission(pull), visibility: visibility === "public" ? "public" : visibility === "private" || visibility === "internal" ? "private" : "unknown" };
  },
  async canPush(run, repo) {
    return (await githubRepoAccess.pushAccess(run, repo)) === "yes";
  },
  async signedIn(run) {
    return (await run("gh", ["auth", "status"])).code === 0;
  },
  signIn(interactive) {
    return interactive("gh", ["auth", "login"]);
  },
};
