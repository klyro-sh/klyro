import type { RepoAccess } from "../codehost/access.js";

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
    if (repo === null) throw new Error(`origin is ${origin}, not a github.com repo; Klyro pushes only to GitHub`);
    return `https://github.com/${repo[1]}/${repo[2]}.git`;
  },
  clone(run, owner, repo, dir) {
    return run("gh", ["repo", "clone", `${owner}/${repo}`, dir], { timeoutMs: 600_000 });
  },
  async canPush(run, repo) {
    const result = await run("gh", ["api", `repos/${repo}`, "--jq", ".permissions.push"], { timeoutMs: 30_000 });
    return result.code === 0 && result.stdout.trim() === "true";
  },
  async signedIn(run) {
    return (await run("gh", ["auth", "status"])).code === 0;
  },
  signIn(interactive) {
    return interactive("gh", ["auth", "login"]);
  },
};
