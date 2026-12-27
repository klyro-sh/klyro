/**
 * Opens a pull request in klyro-sh/klyro-sh.github.io with the files
 * website/docs.ts renders, and queues its merge behind that repository's own
 * build check, so klyro.sh follows `main` and nobody edits its docs. The
 * `syncWebsite` target runs it on every push to `main`
 * (.github/workflows/website.yml).
 *
 * There is one branch, so there is one open pull request at most: a push while
 * it waits for its check replaces what it holds.
 *
 * Node runs this file with type stripping, so it imports nothing of Klyro's own.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GhTasks } from "@zuke/gh";
import { GitTasks } from "@zuke/git";

/** The one repository the workflow's token can write to. */
const REPO = "klyro-sh/klyro-sh.github.io";
const BRANCH = "klyro-sync";
const BOT = { name: "github-actions[bot]", email: "41898282+github-actions[bot]@users.noreply.github.com" };

export interface SyncDeps {
  env(name: string): string | undefined;
  /** The files to publish. */
  render(): Promise<ReadonlyMap<string, string>>;
  git: Pick<typeof GitTasks, "clone" | "checkout" | "add" | "status" | "commit" | "push">;
  gh: Pick<typeof GhTasks, "run">;
}

/** Git settings as environment variables, so the token is in no process's arguments and in no file. */
function pushAuth(token: string): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };
}

/** Renders the docs and publishes them to the website; `folder` is where they go there, replaced as a whole. */
export async function syncWebsite(folder: string, deps: Pick<SyncDeps, "env" | "render"> & Partial<SyncDeps>): Promise<void> {
  const { git = GitTasks, gh = GhTasks } = deps;
  if (deps.env("GITHUB_REPOSITORY") !== "klyro-sh/klyro" || deps.env("GITHUB_REF") !== "refs/heads/main") {
    throw new Error("syncWebsite runs in CI on klyro-sh/klyro's main only; ./zuke websiteDocs writes the same files to dist/website/");
  }
  const token = deps.env("WEBSITE_TOKEN") ?? "";
  if (token === "") throw new Error("syncWebsite needs WEBSITE_TOKEN, a token that can write to the website's repository");

  const files = await deps.render();
  const sha = deps.env("GITHUB_SHA") ?? "";
  const dir = await mkdtemp(join(tmpdir(), "klyro-website-"));
  try {
    // The website is public: reading it needs no token.
    await git.clone((s) => s.repository(`https://github.com/${REPO}.git`).directory(dir).depth(1));
    await git.checkout((s) => s.dir(dir).ref(BRANCH).create());
    await rm(join(dir, folder), { recursive: true, force: true });
    for (const [path, text] of files) {
      const target = join(dir, folder, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, text);
    }
    await git.add((s) => s.dir(dir).all());
    const { stdout } = await git.status((s) => s.dir(dir).porcelain().quiet());
    if (stdout.trim() === "") {
      console.log("The website already matches: nothing to do.");
      return;
    }
    const title = `docs: sync from klyro@${sha.slice(0, 7)}`;
    await git.commit((s) => s.dir(dir).config("user.name", BOT.name).config("user.email", BOT.email).message(title));
    await git.push((s) => s.dir(dir).args("--force", "origin", `HEAD:refs/heads/${BRANCH}`).env(pushAuth(token)));

    const body = `Written by \`./zuke syncWebsite\` from https://github.com/klyro-sh/klyro/commit/${sha}. It merges once the site builds with it. Change the text in klyro-sh/klyro, not here.`;
    const pr = (...words: string[]) =>
      gh.run((s) => s.command("pr", ...words).repo(REPO).cwd(dir).env({ GH_TOKEN: token }).noThrow().quiet());
    // A fork's branch can have the same name; its pull request is not ours.
    const listed = await pr("list", "--head", BRANCH, "--json", "number,isCrossRepository", "--jq", ".[] | select(.isCrossRepository | not) | .number");
    if (listed.code !== 0) throw new Error(`could not look for the website's pull request: ${listed.stderr.trim()}`);
    const open = listed.stdout.trim();
    if (!/^\d*$/.test(open)) throw new Error(`expected at most one open pull request of the website, but gh named: ${open}`);
    const written =
      open === ""
        ? await pr("create", "--head", BRANCH, "--base", "main", "--title", title, "--body", body)
        : await pr("edit", open, "--title", title, "--body", body);
    if (written.code !== 0) throw new Error(`could not open or update the website's pull request: ${written.stderr.trim()}`);
    // `gh pr create` prints the address of what it opened.
    const ours = open === "" ? written.stdout.trim() : open;
    if (ours === "") throw new Error("gh opened the website's pull request without naming it");
    // GitHub refuses --auto when the website's main requires no check: a sync must never merge unbuilt.
    const merged = await pr("merge", ours, "--auto", "--squash");
    if (merged.code !== 0) throw new Error(`the website's pull request is open, but its merge could not be queued: ${merged.stderr.trim()}`);
    console.log(`The website's pull request for ${sha.slice(0, 7)} merges once its build passes.`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
