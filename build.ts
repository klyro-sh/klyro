import { createHash, randomUUID } from "node:crypto";
import { access, appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { aiReviewWorkflow, budget, genericReviewer, type Reviewer, securityReviewer } from "@zuke/ai";
import { assertFileExists, Build, CiFile, cicd, type CiUses, EnvTasks, FileTasks, parameter, ProcessTasks, run, target, ZUKE_ACTION } from "@zuke/core";
import { GhTasks } from "@zuke/gh";
import { GitTasks, gitInfo } from "@zuke/git";
import { NodeTasks } from "@zuke/node";
import { NpmTasks } from "@zuke/npm";
import { TscTasks } from "@zuke/tsc";
import { ViteTasks } from "@zuke/vite";
import { VitestTasks } from "@zuke/vitest";
import { z } from "zod";
import type { ReleaseTagResult } from "./src/release.js";

/**
 * The branch a pull request merges into (GITHUB_BASE_REF on a pull_request
 * run), so a stacked PR is reviewed against its parent branch, not main.
 * main on a local run and on a comment-started run, where ZUKE_REVIEW_PR
 * makes the reviewer fetch the PR and its base itself.
 */
const reviewBaseBranch = (): string => {
  const base = EnvTasks.get("GITHUB_BASE_REF") ?? "";
  return base === "" ? "main" : base;
};

/**
 * The audit target's body: fails on a dependency with a high or critical
 * vulnerability, then, on CI, on an installed package whose registry signature
 * is missing or invalid. `githubActions` is the GITHUB_ACTIONS value the
 * target reads. Exported so test/dependency-policy.test.ts can run it with and
 * without CI.
 */
export async function auditDependencies(githubActions: string | undefined): Promise<void> {
  await NpmTasks.audit((s) => s.auditLevel("high"));
  // npm audit signatures fetches sigstore's TUF root from
  // tuf-repo-cdn.sigstore.dev, which a worker's sandbox refuses, so only CI
  // runs it (its check job allows the host). Not a security control:
  // GITHUB_ACTIONS is the caller's to set, and CI is the required gate.
  if (githubActions === "true") {
    await NpmTasks.audit((s) => s.signatures());
  } else {
    console.log("audit: registry signatures (npm audit signatures) are checked on CI only.");
  }
}

/** The account the AI review decides as, as GraphQL names it (REST adds a `[bot]` suffix). */
const REVIEW_APP = "klyro-worker-bee";

/** A comment that starts with one of these asks the reviewer for something: ai-review.yml's `if` matches the same two, in any case. */
const REVIEW_COMMANDS = [`@${REVIEW_APP} review`, `@${REVIEW_APP} accept`];

const CommitSha = z.string().regex(/^[0-9a-f]{40}$/);

/** The part of a `pull_request_target` payload that says what started the run, and names the pull request and its head. */
const PullTargetEvent = z.object({ action: z.string(), pull_request: z.object({ number: z.number().int().positive(), head: z.object({ sha: CommitSha }) }) });

const RepositoryName = z.string().regex(/^[\w.-]+\/[\w.-]+$/);

const GitHubTime = z.iso.datetime().transform((time) => Date.parse(time));

/**
 * What the skip decision asks GitHub. The base changes are read as `nodes`,
 * because the timeline's `totalCount` counts every event, whatever the filter.
 */
const REVIEW_STATE_QUERY = `query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      reviews(last: 100) { nodes { state submittedAt body author { __typename login } commit { oid } } }
      comments(last: 100) { pageInfo { hasPreviousPage } nodes { createdAt body } }
      timelineItems(first: 1, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT, BASE_REF_FORCE_PUSHED_EVENT]) {
        nodes { __typename }
      }
    }
  }
}`;

const ReviewState = z.object({
  // GitHub answers a partial failure with `errors` beside `data`: that is a failed read.
  errors: z.undefined().optional(),
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        headRefOid: CommitSha,
        reviews: z.object({
          nodes: z.array(
            z.object({
              state: z.string(),
              submittedAt: GitHubTime.nullable(),
              body: z.string(),
              author: z.object({ __typename: z.string(), login: z.string() }).nullable(),
              commit: z.object({ oid: CommitSha }).nullable(),
            }),
          ),
        }),
        comments: z.object({
          pageInfo: z.object({ hasPreviousPage: z.boolean() }),
          nodes: z.array(z.object({ createdAt: GitHubTime, body: z.string() })),
        }),
        timelineItems: z.object({ nodes: z.array(z.object({ __typename: z.string() })) }),
      }),
    }),
  }),
});

type ReviewedPull = z.infer<typeof ReviewState>["data"]["repository"]["pullRequest"];

/** Whether the App's newest decision approves exactly `head`, on a base that never changed, with no request to the App since. */
function approvalStands(pull: ReviewedPull, head: string): boolean {
  if (pull.headRefOid !== head || pull.timelineItems.nodes.length > 0) return false;
  const decisions = pull.reviews.nodes.filter(
    (review) =>
      review.author?.__typename === "Bot" &&
      review.author.login === REVIEW_APP &&
      ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state),
  );
  // On a tie the later entry wins: GitHub lists reviews oldest first.
  const newest = decisions.reduce<(typeof decisions)[number] | undefined>(
    (best, review) => (best === undefined || (review.submittedAt ?? Infinity) >= (best.submittedAt ?? Infinity) ? review : best),
    undefined,
  );
  if (newest?.state !== "APPROVED" || newest.submittedAt === null || newest.commit?.oid !== head) return false;
  // After a clean merge of the base branch GitHub moves an older approval to
  // the new head; only the body still names the commit that was reviewed.
  // The texts are those of @zuke/ai 2.19.1 (src/approval.js, src/hosts/github_pull_reviews.js):
  // when a release rewords them, nothing matches and every run reviews until this follows.
  // test/review-skip.test.ts reads them from the installed package, so such an update fails the tests.
  if (!newest.body.startsWith("<!-- zuke-ai-decision:APPROVE -->") || !newest.body.includes(`passed on \`${head}\``)) return false;
  const approvedAt = newest.submittedAt;
  // GitHub's times are whole seconds, so a comment in the approval's own second counts as newer.
  const { pageInfo, nodes: comments } = pull.comments;
  if (pageInfo.hasPreviousPage && !comments.some((comment) => comment.createdAt < approvedAt)) return false;
  return !comments.some(
    (comment) => comment.createdAt >= approvedAt && REVIEW_COMMANDS.some((command) => comment.body.toLowerCase().startsWith(command)),
  );
}

/** What started a `pull_request_target` run: the action, and the pull request with its head. */
interface ReviewTrigger {
  readonly action: string;
  readonly number: number;
  readonly head: string;
}

/**
 * What started this run, read once for `needsReview` and `conflictsWithBase`.
 * Undefined, which means a review, for a run no pull request started, and, with
 * one line of fixed text, when the payload or the token is not usable.
 * Exported for test/review-skip.test.ts.
 */
export async function readTrigger(env: (name: string) => string | undefined): Promise<ReviewTrigger | undefined> {
  if (env("GITHUB_EVENT_NAME") !== "pull_request_target") return undefined;
  const unusable = (problem: string) => {
    console.log(`review: ${problem}, so the review runs.`);
    return undefined;
  };
  let event: z.infer<typeof PullTargetEvent>;
  try {
    event = PullTargetEvent.parse(JSON.parse(await readFile(env("GITHUB_EVENT_PATH") ?? "", "utf8")));
  } catch {
    return unusable("cannot read the event payload (GITHUB_EVENT_PATH)");
  }
  const { number, head } = event.pull_request;
  if (env("ZUKE_REVIEW_PR") !== String(number)) return unusable("the event payload names another pull request than ZUKE_REVIEW_PR");
  if ((env("GITHUB_TOKEN") ?? "") === "") return unusable("GITHUB_TOKEN is not set");
  return { action: event.action, number, head: head.sha };
}

/** One GraphQL read of the pull request, with the run's own token. Throws on anything but a 200 answer. */
async function readPull(query: string, pull: number, env: (name: string) => string | undefined, request: typeof fetch): Promise<unknown> {
  const [owner, name] = RepositoryName.parse(env("GITHUB_REPOSITORY")).split("/");
  const response = await request("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${env("GITHUB_TOKEN") ?? ""}`, "content-type": "application/json", "user-agent": "klyro-build" },
    body: JSON.stringify({ query, variables: { owner, name, number: pull } }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 200) throw new Error("unexpected status");
  return response.json();
}

const MERGEABLE_QUERY = `query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { headRefOid mergeable reviews(last: 1, states: [APPROVED]) { nodes { state } } }
  }
}`;

const MergeableState = z.object({
  errors: z.undefined().optional(),
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        headRefOid: CommitSha,
        mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
        reviews: z.object({ nodes: z.array(z.object({ state: z.literal("APPROVED") })) }),
      }),
    }),
  }),
});

/** How often, and how far apart, a run reads whether the pull request conflicts: GitHub works it out after each push. */
const MERGEABLE_READS = 5;
const MERGEABLE_WAIT_MS = 3_000;

/**
 * Whether the pull request a `pull_request_target` run is for conflicts with
 * its base branch, at the head that started the run. The reviewers read
 * `refs/pull/<n>/merge` (@zuke/ai, src/diff.js), which GitHub does not move
 * while there is a conflict: they would read the code of an older head, spend
 * a whole review on it and decide nothing. The push that solves the conflict
 * starts a run of its own. Two reads in a row have to say so, in case the
 * first still tells of the head before; every doubt means no, so the review
 * runs. So does an approval that still stands: GitHub dismisses approvals on a
 * push, but one stored just after it stays, and only the reviewers withdraw it.
 * It never throws and prints only fixed text and the head's short SHA.
 * Exported for test/review-skip.test.ts.
 */
export async function conflictsWithBase(
  trigger: ReviewTrigger | undefined,
  env: (name: string) => string | undefined,
  request: typeof fetch,
  wait: (ms: number) => Promise<unknown> = (ms) => sleep(ms),
): Promise<boolean> {
  if (trigger === undefined) return false;
  const { number, head } = trigger;
  try {
    let conflicts = 0;
    for (let read = 1; read <= MERGEABLE_READS; read++) {
      if (read > 1) await wait(MERGEABLE_WAIT_MS);
      const pull = MergeableState.parse(await readPull(MERGEABLE_QUERY, number, env, request)).data.repository.pullRequest;
      if (pull.headRefOid !== head || pull.mergeable === "MERGEABLE" || pull.reviews.nodes.length > 0) return false;
      conflicts = pull.mergeable === "CONFLICTING" ? conflicts + 1 : 0;
      if (conflicts === 2) {
        console.log(`review: ${head.slice(0, 7)} conflicts with its base branch, so GitHub has no merge of it to review and this run skips the review. The push that solves the conflict starts one.`);
        return true;
      }
    }
  } catch {
    console.log("review: cannot read whether the pull request conflicts with its base branch, so that does not hold the review back.");
  }
  return false;
}

/**
 * Whether the `review` target runs its reviewers: false only for the run that
 * marking a pull request ready starts, when the App already approved exactly
 * its head and nothing since asks for another look. An approval counts towards
 * a merge, so every doubt and every fact that cannot be read means a review.
 * It never throws, and prints only fixed text and the head's short SHA: the
 * token, a review, a comment and an error's message can all hold something a
 * log must not. `env` reads the run's environment and `request` makes the one
 * call to GitHub. Exported for test/review-skip.test.ts.
 */
export async function needsReview(trigger: ReviewTrigger | undefined, env: (name: string) => string | undefined, request: typeof fetch): Promise<boolean> {
  if (trigger?.action !== "ready_for_review") return true;
  const { number, head } = trigger;
  try {
    if (!approvalStands(ReviewState.parse(await readPull(REVIEW_STATE_QUERY, number, env, request)).data.repository.pullRequest, head)) {
      console.log(`review: ${REVIEW_APP} has no approval of ${head.slice(0, 7)} that still stands, so the review runs.`);
      return true;
    }
  } catch {
    console.log("review: cannot read the pull request's reviews and comments from GitHub, so the review runs.");
    return true;
  }
  console.log(`review: ${REVIEW_APP} already approved ${head.slice(0, 7)}, so this run skips the review.`);
  return false;
}

/** Dependabot's login. GitHub allows no brackets in a person's login, so only the app has it. */
const DEPENDABOT = "dependabot[bot]";

/** The part of GitHub's pull_request event payload the changelog target reads. */
const PullRequestEvent = z.object({
  pull_request: z.object({ user: z.object({ login: z.string() }).nullish() }).optional(),
});

/**
 * Who opened the pull request, from the event payload GitHub writes for the
 * run (the file at GITHUB_EVENT_PATH). Undefined when there is no payload or
 * it names no pull request author; throws when the payload cannot be read.
 */
async function pullRequestAuthor(eventPath: string | undefined): Promise<string | undefined> {
  if (eventPath === undefined || eventPath === "") return undefined;
  try {
    return PullRequestEvent.parse(JSON.parse(await readFile(eventPath, "utf8"))).pull_request?.user?.login;
  } catch (error) {
    throw new Error(
      `cannot read the pull request's author from GitHub's event payload at ${eventPath} (GITHUB_EVENT_PATH): ${(error as Error).message}. Re-run the job, or add a changelog entry, which needs no author.`,
      { cause: error },
    );
  }
}

/**
 * The changelog target's body: on a pull request, fails unless it adds an
 * entry under changes/ or Dependabot opened it, since Dependabot cannot write
 * one. The author comes from GitHub's event payload, never from the branch
 * name or a commit, which a contributor chooses. `baseRef` and `eventPath` are
 * the GITHUB_BASE_REF and GITHUB_EVENT_PATH values the target reads. Exported
 * for test/changelog-target.test.ts.
 */
export async function checkChangelogEntry(baseRef: string | undefined, eventPath: string | undefined): Promise<void> {
  if ((baseRef ?? "") === "") return;
  // CI checks out the PR's merge commit, whose first parent is the base branch.
  const added = await GitTasks.diffNames((s) => s.commits("HEAD^1", "HEAD").diffFilter("A").paths("changes/"));
  // The same rule as isEntryFile in src/changelog.ts: a Markdown file directly in changes/, not its README.
  if (added.some((file) => /^changes\/[^/]+\.md$/.test(file) && file !== "changes/README.md")) return;
  if ((await pullRequestAuthor(eventPath)) === DEPENDABOT) {
    console.log("changelog: Dependabot opened this pull request, so it needs no entry.");
    return;
  }
  throw new Error(
    "this pull request adds no changelog entry: add changes/<branch-name>.md with a `---`/`type: feature | fix | change`/`---` header and a sentence or two for the owner",
  );
}

/**
 * Sets 0755 on `file`. tsc writes dist/bin.js as 0644, and `npm link` points the
 * owner's `klyro` command at it, so every build keeps that command runnable.
 */
export async function markExecutable(file: string): Promise<void> {
  await chmod(file, 0o755);
}

/**
 * zizmor, the workflow security linter the `lintWorkflows` target runs: one
 * release, and the SHA-256 of each release archive it may run, keyed
 * `<platform>-<arch>` as Node names them. Each archive holds one file,
 * `zizmor`. Dependabot cannot track this pin: a bump is an edit here that the
 * owner approves, as is any new ignore in .github/zizmor.yml.
 */
export const ZIZMOR = {
  version: "1.33.1",
  builds: {
    "linux-x64": {
      asset: "zizmor-x86_64-unknown-linux-gnu.tar.gz",
      sha256: "3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43",
    },
    "darwin-arm64": {
      asset: "zizmor-aarch64-apple-darwin.tar.gz",
      sha256: "68516d45723aac36e9c87c47d56e8418009fcb919c6ceb44514d85b9d0c1c011",
    },
  },
} as const;

export interface ZizmorBuild {
  asset: string;
  sha256: string;
}

/** The pinned zizmor build for this platform and architecture; throws for any other pair. */
export function zizmorBuild(platform: string, arch: string): ZizmorBuild {
  const key = `${platform}-${arch}`;
  const build = (ZIZMOR.builds as Record<string, ZizmorBuild | undefined>)[key];
  if (build === undefined) {
    throw new Error(`zizmor: no pinned build for ${key}; CI's "Workflow lint (zizmor)" job runs the lint on Linux x64`);
  }
  return build;
}

/** Throws unless `bytes` hash to `expected` (lowercase hex SHA-256); `name` says which file. */
export function checkSha256(bytes: Uint8Array, expected: string, name: string): void {
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) throw new Error(`zizmor: ${name} has SHA-256 ${actual}, expected ${expected}`);
}

/** What lintWorkflows reads and runs, so test/workflow-lint.test.ts can run it with fakes. */
export interface LintWorkflowsDeps {
  root: string;
  platform: string;
  arch: string;
  download(url: string): Promise<Uint8Array>;
  exec(command: string, args: string[]): Promise<{ code: number }>;
  /** The archive and its pin; zizmorBuild(platform, arch) when absent. Tests pass a fake pin here. */
  build: ZizmorBuild;
}

/**
 * The default download: curl, which honours the proxy a worker's sandbox sets
 * (Node's fetch does not, so it fails there). -f fails on an HTTP error.
 */
async function curlBytes(url: string): Promise<Uint8Array> {
  const out = await ProcessTasks.run("curl", (s) => s.args("-fsSL", url).stdout("piped"));
  if (out.code !== 0) throw new Error(`zizmor: download of ${url} failed (curl exit ${out.code})`);
  return out.stdout;
}

/** Whether this checkout's clone is shallow; false when git cannot say. */
async function isShallowClone(): Promise<boolean> {
  const out = await ProcessTasks.run("git", (s) => s.args("rev-parse", "--is-shallow-repository").stdout("piped"));
  return out.code === 0 && new TextDecoder().decode(out.stdout).trim() === "true";
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The `lintWorkflows` target's body: fetches the pinned zizmor build into
 * .zuke/tools (once), checks its SHA-256 on every run before anything is
 * extracted, unpacks it into an emptied bin/, and runs zizmor offline on the
 * workflows and Dependabot's config. It fails on any finding zizmor reports.
 */
export async function lintWorkflows(deps: Partial<LintWorkflowsDeps> = {}): Promise<void> {
  const root = deps.root ?? process.cwd();
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const download = deps.download ?? curlBytes;
  // ProcessTasks.run throws only when the command cannot start; a non-zero exit comes back in `code`.
  const exec =
    deps.exec ?? (async (command: string, args: string[]) => ProcessTasks.run(command, (s) => s.args(...args).cwd(root)));

  const build = deps.build ?? zizmorBuild(platform, arch);
  const cache = join(root, ".zuke", "tools", `zizmor-${ZIZMOR.version}`);
  const archive = join(cache, build.asset);
  await mkdir(cache, { recursive: true });

  if (!(await exists(archive))) {
    const url = `https://github.com/zizmorcore/zizmor/releases/download/v${ZIZMOR.version}/${build.asset}`;
    const bytes = await download(url);
    // Checked in memory first, so only verified bytes reach the disk; the temp
    // file and rename keep a half-written archive from ever being cached.
    checkSha256(bytes, build.sha256, build.asset);
    const temp = join(cache, `${build.asset}.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, bytes);
      await rename(temp, archive);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }

  // The cached archive is checked again on every run, before anything is extracted from it.
  try {
    checkSha256(await readFile(archive), build.sha256, build.asset);
  } catch (error) {
    await rm(archive, { force: true });
    throw error;
  }

  const bin = join(cache, "bin");
  await rm(bin, { recursive: true, force: true });
  await mkdir(bin, { recursive: true });
  const untar = await exec("tar", ["-xzf", archive, "-C", bin]);
  if (untar.code !== 0) throw new Error(`zizmor: tar could not extract ${build.asset} (exit ${untar.code})`);

  const { code } = await exec(join(bin, "zizmor"), [
    "--offline",
    "--config",
    ".github/zizmor.yml",
    ".github/workflows",
    ".github/dependabot.yml",
  ]);
  if (code !== 0) throw new Error(`zizmor found problems (exit ${code})`);
}

/**
 * The `releaseCheck` target's body: checks the tag GITHUB_REF_NAME names,
 * prints what was checked, and hands the tag object's id on through
 * GITHUB_OUTPUT. Throws with the reason for anything but a valid tag.
 */
export async function releaseCheck(env: (name: string) => string | undefined, check: (tag: string) => Promise<ReleaseTagResult>): Promise<void> {
  const tag = env("GITHUB_REF_NAME") ?? "";
  if (tag === "") throw new Error("releaseCheck: GITHUB_REF_NAME is not set; it names the tag to check");
  const result = await check(tag);
  if (result.kind === "refused") throw new Error(`releaseCheck: the tag is refused: ${result.reason}`);
  if (result.kind === "unavailable") throw new Error(`releaseCheck: the tag could not be checked: ${result.reason}`);
  const output = env("GITHUB_OUTPUT") ?? "";
  if (output !== "") await appendFile(output, `tagObject=${result.object}\n`);
  console.log(`tag          ${result.tag}`);
  console.log(`tag object   ${result.object}`);
  console.log(`commit       ${result.commit}`);
  console.log(`signed by    ${result.principal}`);
  console.log(`fingerprint  ${result.fingerprint}`);
}

/** `text` as JSON that fits `schema`; an error says where it came from (`source`) and what to do about it (`fix`). */
function parseJson<T>(source: string, text: string, schema: z.ZodType<T>, fix: string): T {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${source} is not JSON; ${fix}`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new Error(`${source} cannot be used; ${fix}:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

const PackageJson = z.object({ version: z.string() });

/** The version in package.json. */
async function packageVersion(): Promise<string> {
  return parseJson("package.json", await readFile("package.json", "utf8"), PackageJson, "give it a version").version;
}

/** The `cbom` target's body: writes the CBOM of src/crypto/inventory.ts to `path`. */
export async function writeCbom(path: string): Promise<void> {
  const inventory = (await import("./src/crypto/inventory" + ".ts")) as typeof import("./src/crypto/inventory.js");
  const generator = (await import("./src/crypto/cbom" + ".ts")) as typeof import("./src/crypto/cbom.js");
  const version = await packageVersion();
  const bom = generator.buildCbom(inventory.CRYPTO_INVENTORY, version);
  await FileTasks.createDirectory(dirname(path));
  await FileTasks.writeText(path, `${JSON.stringify(bom, null, 2)}\n`);
}

/** The `reflow` target's body: rewrites each file of SENTENCE_PER_LINE under `root` that is not in its form, and prints its name. */
export async function reflowDocuments(root: string): Promise<void> {
  const { SENTENCE_PER_LINE, reflow } = (await import("./src/markdown-lines" + ".ts")) as typeof import("./src/markdown-lines.js");
  for (const file of SENTENCE_PER_LINE) {
    const path = join(root, file);
    const text = await readFile(path, "utf8");
    const lines = reflow(text);
    if (lines === text) continue;
    await writeFile(path, lines);
    console.log(`Rewrote ${file}`);
  }
}

/**
 * The SHA-256 of every file of the build in `dist` (src/dist-files.ts), in the
 * format `shasum -a 256 -c` reads, sorted by the path's bytes. An entry it
 * cannot list faithfully is an error, never left out.
 */
export async function distManifest(dist: string): Promise<string> {
  const { distEntries } = (await import("./src/dist-files" + ".ts")) as typeof import("./src/dist-files.js");
  const files: string[] = [];
  for await (const { path, kind } of distEntries(dist)) {
    if (/[\\\p{Cc}]/u.test(path)) throw new Error(`releaseAssets: ${JSON.stringify(path)} in dist/ has a backslash or a control character in its name`);
    if (kind === "file") files.push(path);
    else if (kind !== "folder") throw new Error(`releaseAssets: dist/${path} is neither a regular file nor a folder`);
  }
  files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const lines: string[] = [];
  for (const path of files) lines.push(`${createHash("sha256").update(await readFile(join(dist, path))).digest("hex")}  ${path}\n`);
  return lines.join("");
}

/** What a release was built from and on. */
export interface ReleaseBuild {
  commit: string;
  /** Node's version. */
  node: string;
  platform: string;
}

const NpmSbom = z.looseObject({
  bomFormat: z.literal("CycloneDX"),
  metadata: z.looseObject({ component: z.looseObject({ name: z.string() }) }),
  components: z.array(z.looseObject({ name: z.string(), version: z.string() })),
});

const LockedPackages = z.object({ packages: z.record(z.string(), z.object({ name: z.string().optional(), version: z.string() })) });

/**
 * The release's SBOM: what `npm sbom` printed, without the values that are new
 * on each run, and with the build it belongs to. Throws unless it lists
 * exactly the packages of `lock`, the text of package-lock.json.
 */
export function releaseSbom(npmOutput: string, lock: string, build: ReleaseBuild): string {
  const document = parseJson("releaseAssets: the output of npm sbom", npmOutput, NpmSbom, "it must be a CycloneDX document, so check what `npm sbom --sbom-format cyclonedx --package-lock-only` prints");
  const { serialNumber: _serial, ...bom } = document;
  const { timestamp: _time, ...metadata } = bom.metadata;
  requireLockedPackages(bom.components, lock);
  const properties = [
    { name: "klyro:commit", value: build.commit },
    { name: "klyro:node", value: build.node },
    { name: "klyro:platform", value: build.platform },
  ];
  const component = { ...metadata.component, name: "klyro" };
  return `${JSON.stringify({ ...bom, metadata: { ...metadata, component, properties } }, null, 2)}\n`;
}

/**
 * Throws unless `components` are exactly the packages of the lockfile. npm 11
 * names an aliased package after its folder, npm 12 by its own name, which the
 * lock entry holds as `name`: either is taken, but one for the whole document.
 */
function requireLockedPackages(components: readonly { name: string; version: string }[], lock: string): void {
  const { "": _root, ...packages } = parseJson("releaseAssets: package-lock.json", lock, LockedPackages, "every package needs a version, so write it again with `npm install --package-lock-only`").packages;
  const entries = Object.entries(packages).map(([path, { name, version }]) => ({ folder: path.split("node_modules/").at(-1) ?? "", name, version }));
  const listed = new Set(components.map(({ name, version }) => `${name}@${version}`));
  const differences = [
    new Set(entries.map(({ folder, version }) => `${folder}@${version}`)),
    new Set(entries.map(({ folder, name, version }) => `${name ?? folder}@${version}`)),
  ].map((locked) => ({ missing: [...locked].filter((pair) => !listed.has(pair)), extra: [...listed].filter((pair) => !locked.has(pair)) }));
  differences.sort((a, b) => a.missing.length + a.extra.length - (b.missing.length + b.extra.length));
  const { missing = [], extra = [] } = differences[0] ?? {};
  if (missing.length === 0 && extra.length === 0) return;
  const some = (pairs: readonly string[]): string => pairs.slice(0, 5).join(", ") || "none";
  throw new Error(`releaseAssets: the SBOM does not list exactly the packages in package-lock.json; missing: ${some(missing)}; not locked: ${some(extra)}`);
}

const BuildStamp = z.object({ commit: z.string(), dirty: z.boolean() });

/**
 * The `releaseAssets` target's body: empties dist/release/ and writes the
 * manifest of dist/, the SBOM and the CBOM there; their paths. `npmSbom` gives
 * what `npm sbom` prints.
 */
export async function writeReleaseAssets(npmSbom: () => Promise<string>, dist = "dist"): Promise<string[]> {
  const folder = join(dist, "release");
  await rm(folder, { recursive: true, force: true });
  const stamp = parseJson("releaseAssets: dist/build.json", await readFile(join(dist, "build.json"), "utf8"), BuildStamp, "write it again with `./zuke compile`");
  if (stamp.dirty) throw new Error("releaseAssets: dist/ was built from a checkout with uncommitted changes; commit or remove them first");
  const version = await packageVersion();
  const build = { commit: stamp.commit, node: process.version, platform: `${process.platform}-${process.arch}` };
  const manifest = await distManifest(dist);
  const sbom = releaseSbom(await npmSbom(), await readFile("package-lock.json", "utf8"), build);
  const path = (suffix: string): string => join(folder, `klyro-v${version}-${suffix}`);
  await mkdir(folder, { recursive: true });
  await writeFile(path("dist.sha256"), manifest);
  await writeFile(path("sbom.cdx.json"), sbom);
  await writeCbom(path("cbom.cdx.json"));
  return ["dist.sha256", "sbom.cdx.json", "cbom.cdx.json"].map(path);
}

/** The hosts a job that holds a secret may reach: what the launcher, npm, git and gh need. */
const BUILD_ENDPOINTS = [
  "nodejs.org:443",
  "registry.npmjs.org:443",
  "github.com:443",
  "api.github.com:443",
  "codeload.github.com:443",
  "objects.githubusercontent.com:443",
  "release-assets.githubusercontent.com:443",
];

/**
 * The action every job that checks out, but the Scorecard's, starts with; it brings
 * step-security/harden-runner with it. Stated here because @zuke/core's own
 * default is older: its harden-runner v2.20.0 drops allowed hosts in block
 * mode on runners where GitHub changed the DNS setup.
 */
const ZUKE_PRELUDE: CiUses = { ref: "zuke-build/zuke@56412809d64582a6eaf4722ba54a35785a9808f6", version: "v1.0.13" };

/** The upload action both ci.yml and release.yml use. */
const UPLOAD_ARTIFACT = { ref: "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9", version: "v7.0.2" };

/**
 * A GitHub workflow that runs on a push of tags. Zuke's push trigger takes
 * branches only, so the pipeline gives the tag pattern as the push branches
 * and `render` writes that one key as `tags:`. It throws unless the push
 * trigger holds the file's only `branches:` key, so a pattern meant for tags
 * never reaches a branch filter. Its spec needs a `path`: without one, Zuke
 * replaces the object by a plain CiFile. A Zuke version that writes the
 * trigger in another way fails here and in test/release-workflow.test.ts, so
 * in the pull request that brings it, never at a release. Once Zuke's push
 * trigger takes tags, `cicd` replaces this class: klyro-sh/klyro#932.
 */
export class TagPushFile extends CiFile {
  override render(): string {
    const text = super.render();
    const pushBranches = /^("on":\n {2}push:\n {4})branches:$/m;
    if (!pushBranches.test(text) || text.match(/^[ \t]*branches:/gm)?.length !== 1) {
      throw new Error(`${this.path}: a tag workflow needs a push trigger that holds the only \`branches:\` key`);
    }
    return text.replace(pushBranches, "$1tags:");
  }
}

/** Where release.yml's publish job puts the files the build job made. */
const RELEASE_FOLDER = "release";

/**
 * The start of both shell steps of release.yml's publish job. `same_tag` fails
 * the step unless GitHub's tag is still the tag object the check job verified,
 * on the commit this run builds. The values come from the environment, never
 * from an expression in the script.
 */
const SAME_TAG = `set -euo pipefail
refuse() {
  echo "::error::$1"
  exit 1
}
same_tag() {
  local ref target
  [ -n "$TAG_OBJECT" ] || refuse "The check job named no tag object."
  ref="$(gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$GITHUB_REF_NAME" --jq '.object.type + " " + .object.sha')" || refuse "The tag could not be read."
  [ "$ref" = "tag $TAG_OBJECT" ] || refuse "The tag is not the tag object that was checked."
  target="$(gh api "repos/$GITHUB_REPOSITORY/git/tags/$TAG_OBJECT" --jq '.object.type + " " + .object.sha')" || refuse "The tag object could not be read."
  [ "$target" = "commit $GITHUB_SHA" ] || refuse "The tag object does not name the commit of this run."
}`;

/**
 * What gh prints for each page of the list of releases: the line "page", then
 * "tag <name>" for every release. An answer of another shape makes gh fail, and
 * one without any page prints no "page".
 */
const LISTED_TAGS = 'if type == "array" then "page", (.[].tag_name | if type == "string" then "tag " + . else error("a release has no tag name") end) else error("not a list of releases") end';

/**
 * Fails unless the tag is the one that was checked and no release or draft has
 * its name. GitHub lists drafts only to a token that may write contents, as
 * this job's may.
 */
const REFUSE_RELEASED_TAG = `${SAME_TAG}
same_tag
listed="$(gh api --paginate "repos/$GITHUB_REPOSITORY/releases" --jq '${LISTED_TAGS}')" || refuse "The releases could not be listed."
newline=$'\\n'
lines="$newline$listed$newline"
page="\${newline}page$newline"
tag="\${newline}tag $GITHUB_REF_NAME$newline"
[ "\${lines#*$page}" != "$lines" ] || refuse "The releases could not be listed."
[ "\${lines#*$tag}" = "$lines" ] || refuse "The tag already has a release or a draft."`;

/** Publishes the release with its four files. gh uploads them to a draft and publishes it last. */
const CREATE_RELEASE = `${SAME_TAG}
files="${RELEASE_FOLDER}/klyro-$GITHUB_REF_NAME"
[ -s "$BUNDLE" ] || refuse "The provenance bundle is missing."
cp "$BUNDLE" "$files-provenance.sigstore.json"
same_tag
gh release create "$GITHUB_REF_NAME" \\
  "$files-dist.sha256" \\
  "$files-sbom.cdx.json" \\
  "$files-cbom.cdx.json" \\
  "$files-provenance.sigstore.json" \\
  --repo "$GITHUB_REPOSITORY" \\
  --verify-tag \\
  --title "Klyro $GITHUB_REF_NAME" \\
  --notes "How to check this release: https://github.com/klyro-sh/klyro/blob/main/docs/releasing.md#check-a-release"`;

/** How the title of every issue `reportMainFailure` files starts; an open one is commented on, not filed twice. The clerk looks for it (src/pipeline/main-failure.ts holds the same text). */
export const MAIN_FAILURE_TITLE = "CI failed on main";

/** The login gh reports for an issue the workflow's own token opened; src/github/workflow-bot.ts holds the same text. */
export const ACTIONS_AUTHOR = "app/github-actions";

/** The macOS job's name, a required check on main; src/pipeline/macos-rerun.ts matches the same name. */
const MACOS_CHECK = "Full check (macos-latest)";

/** The fields of GitHub's "list jobs for a workflow run attempt" the report reads. */
const runJobsSchema = z.object({
  jobs: z.array(z.object({ id: z.number().int().positive(), name: z.string(), conclusion: z.string().nullable(), runner_name: z.string().nullable(), html_url: z.string() })),
});

/** What the issue says about a job, by its conclusion. */
const FAILURE_WORDS: Record<string, string> = { failure: "failed", timed_out: "timed out" };

/** The most of a job's log the report reads, and the time both requests for it get together. */
const JOB_LOG_LIMITS = { bytes: 50 * 1024 * 1024, ms: 60_000 };

/**
 * Reads a job's log and gives `take` its whole lines, piece by piece, so that
 * the logs of several jobs are not all in memory whole. GitHub answers with a
 * redirect to another host: src/codehost/download.ts holds the rules for it,
 * such as that the second request goes without the token. `gh api` refuses a
 * text with colour codes, and `gh run view` has no log of a run that goes on.
 */
async function readJobLog(repo: string, id: number, token: string, take: (lines: string) => void): Promise<void> {
  const { downloadFrom, redirectAddress } = (await import("./src/codehost/download" + ".ts")) as typeof import("./src/codehost/download.js");
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), JOB_LOG_LIMITS.ms);
  try {
    const answer = await fetch(`https://api.github.com/repos/${repo}/actions/jobs/${id}/logs`, {
      redirect: "manual",
      signal: limit.signal,
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` },
    });
    await answer.body?.cancel();
    const address = redirectAddress("GitHub's API", answer.status, answer.headers.get("location"));
    const decoder = new TextDecoder();
    let rest = "";
    await downloadFrom(fetch, address, { maxBytes: JOB_LOG_LIMITS.bytes, signal: limit.signal }, (piece) => {
      const text = decoder.decode(piece, { stream: true });
      const end = text.lastIndexOf("\n") + 1;
      if (end > 0) {
        take(rest + text.slice(0, end));
        rest = "";
      }
      rest += text.slice(end);
    });
    take(rest + decoder.decode());
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The lines under each job that name its failed test files; none for a job
 * whose log cannot be read or names none. The logs are read at the same time,
 * so that slow ones do not use up the job's own time limit. What a log or an
 * error says is never printed.
 */
async function failedFileLines(repo: string, token: string | undefined, jobs: ReadonlyArray<{ id: number; name: string }>): Promise<string[][]> {
  const { failedTestFiles, MAX_FAILED_FILES, MAX_MORE_FILES } = (await import("./src/quality/failed-tests" + ".ts")) as typeof import("./src/quality/failed-tests.js");
  const none = (why: string): string[][] => {
    console.warn(`The logs of the failed jobs could not be read: ${why}.`);
    return jobs.map(() => []);
  };
  if (token === undefined || token === "") return none("GH_TOKEN is not set");
  const listed = await GitTasks.lsFileNames((s) => s.paths("test", "web/src").quiet()).catch(() => undefined);
  if (listed === undefined) return none("git ls-files failed");
  const known = new Set(listed);
  return Promise.all(
    jobs.map(async ({ id, name }) => {
      try {
        const found = new Set<string>();
        await readJobLog(repo, id, token, (lines) => {
          for (const file of failedTestFiles(lines, known)) found.add(file);
        });
        const files = [...found].sort();
        const more = Math.min(files.length - MAX_FAILED_FILES, MAX_MORE_FILES);
        return [...files.slice(0, MAX_FAILED_FILES).map((file) => `  - \`${file}\``), ...(more > 0 ? [`  - and ${more} more`] : [])];
      } catch {
        console.warn(`The log of the job "${name}" could not be read.`);
        return [];
      }
    }),
  );
}

/**
 * The `reportMainFailure` target's body: reads the jobs of the CI run it is
 * part of and files one issue for those that failed, or comments on the one
 * still open. It names no track: the owner's clerk gives the issue to a triage
 * session (src/pipeline/main-failure.ts). A job cancelled after it got a runner
 * most likely timed out, so it counts as failed. One cancelled without a runner
 * tested nothing and does not count: GitHub is short of macOS runners, and no
 * change to Klyro fixes that. Under each job stand the test files its log says
 * failed, only by names git lists in this checkout: src/tracks/failure-report.ts
 * checks the same form.
 * Exported so test/main-failure.test.ts can run it.
 */
export async function reportMainFailure(env: (name: string) => string | undefined = (name) => EnvTasks.get(name)): Promise<void> {
  const need = (name: string): string => {
    const value = env(name);
    if (value === undefined || value === "") throw new Error(`reportMainFailure runs in CI only: ${name} is not set`);
    return value;
  };
  const repo = need("GITHUB_REPOSITORY");
  const sha = need("GITHUB_SHA");
  const runId = need("GITHUB_RUN_ID");
  const attempt = need("GITHUB_RUN_ATTEMPT");
  const listed = await GhTasks.api(`repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`);
  const failed = runJobsSchema
    .parse(JSON.parse(listed.stdout))
    .jobs.filter((job) => job.conclusion === "failure" || job.conclusion === "timed_out" || (job.conclusion === "cancelled" && (job.runner_name ?? "") !== ""));
  if (failed.length === 0) {
    console.log("No job failed: nothing to report. A job cancelled for want of a runner does not count.");
    return;
  }
  const files = await failedFileLines(repo, env("GH_TOKEN"), failed);
  const facts = [
    `CI failed on \`main\` at ${sha}.`,
    "",
    ...failed.flatMap((job, i) => [
      `- [${job.name}](${job.html_url}): ${FAILURE_WORDS[job.conclusion ?? ""] ?? "cancelled while it ran, most likely a timeout"}`,
      ...(files[i] ?? []),
    ]),
    "",
    `Run: https://github.com/${repo}/actions/runs/${runId}/attempts/${attempt}`,
  ].join("\n");
  const open = await GhTasks.issueListEntries((s) => s.repo(repo).state("open").limit(1000));
  const known = open.find((issue) => issue.author === ACTIONS_AUTHOR && issue.title?.startsWith(MAIN_FAILURE_TITLE) === true);
  if (known?.number !== undefined) {
    const { number } = known;
    await GhTasks.issueComment((s) => s.repo(repo).selector(number).body(facts));
    return;
  }
  const macosNote = "\n\nThe macOS check runs only on `main`, so this failure may come from an earlier merge whose macOS job got no runner.";
  const body = failed.some((job) => job.name === MACOS_CHECK) ? facts + macosNote : facts;
  // gh refuses the whole issue for a label the repo does not have, and Klyro creates klyro:urgent only when it next changes a ticket.
  // Any failed read counts as no label: the issue matters more than its place in the queue.
  const urgent = await GhTasks.api(`repos/${repo}/labels/klyro%3Aurgent`).then(
    () => ["klyro:urgent"],
    () => [],
  );
  await GhTasks.issueCreate((s) =>
    s
      .repo(repo)
      .title(`${MAIN_FAILURE_TITLE}: ${failed.map((job) => job.name).join(", ")}`)
      .label("klyro:new", ...urgent)
      .body(body),
  );
}

/**
 * Runs one of Klyro's own programs that needs the terminal, and gives its exit
 * code. Ctrl-C reaches every process on the terminal, Zuke too; the program
 * handles it, so Zuke's own handlers, which cancel the build and exit on a
 * second press, are set aside while it runs.
 */
async function runAtTerminal(program: string): Promise<number> {
  const zukeHandlers = process.listeners("SIGINT");
  process.removeAllListeners("SIGINT");
  const ignore = (): void => {};
  process.on("SIGINT", ignore);
  try {
    return (await ProcessTasks.run(process.execPath, (s) => s.args(program))).code;
  } finally {
    process.off("SIGINT", ignore);
    for (const handler of zukeHandlers) process.on("SIGINT", handler);
  }
}

/** The body of the target `authorTrial`: an exit code other than 0 fails it, which `ProcessTasks.run` gives back without an error. */
export async function runAuthorTrial(start: (program: string) => Promise<number> = runAtTerminal): Promise<void> {
  const code = await start("dist/runtimes/claude-code/author-trial/main.js");
  if (code !== 0) throw new Error(`authorTrial failed (exit ${code}): not every point holds, or the trial did not run to its end; its own output says which`);
}

/**
 * Klyro's whole build. The ./zuke launcher installs the exact dependencies in
 * package-lock.json (npm ci) before the build starts, and only again when the
 * lockfile changes, so no target installs them.
 *
 * Run `./zuke` for the full check CI runs, or
 * `./zuke <target>` for one step; `./zuke --list` shows every target.
 */
class KlyroBuild extends Build {
  /**
   * CI is generated from this build: running any target rewrites
   * .github/workflows/ci.yml, and on CI the build fails if the committed file
   * is stale. Each full-check job runs `./zuke`. macOS is where Klyro
   * runs today; Ubuntu keeps it honest for the Linux adapter to come. macOS
   * runs on main only, after Ubuntu passes: GitHub is short of macOS runners,
   * and a PR waited hours for one. When a job fails on main, reportFailure
   * files an issue, which the clerk gives to the triage. On main each
   * commit gets its own concurrency group, so merges never cancel each other's
   * run; a PR branch keeps one group, and a new push cancels its older run.
   */
  ci = cicd({
    provider: "github",
    pipeline: {
      bootstrap: { action: ZUKE_PRELUDE },
      // Pull requests into any branch, so stacked PRs get checks too.
      triggers: { push: ["main"], pullRequest: ["**"] },
      concurrency: {
        group: "ci-${{ github.ref == 'refs/heads/main' && github.sha || github.ref }}",
        cancelInProgress: true,
      },
      // A pull request is checked out as its merge commit; one parent back is the
      // base branch, which the changelog target compares against.
      checkout: { fetchDepth: 2 },
      jobs: [
        {
          id: "check",
          name: "Full check (ubuntu-latest)",
          runsOn: "ubuntu-latest",
          timeoutMinutes: 20,
          // The job's own token reads and nothing more; test/workflows.test.ts
          // fails a job without a permissions block of its own.
          permissions: { contents: "read" },
        },
        {
          // The same full check on macOS, on main only, once Ubuntu passes. On a
          // PR it is skipped, which the ruleset counts as passed. Both names are
          // required checks on main; keep them exact.
          id: "checkMacos",
          name: MACOS_CHECK,
          runsOn: "macos-latest",
          needs: ["check"],
          if: "github.event_name == 'push' && github.ref == 'refs/heads/main'",
          // Passing runs take 16 to 19 minutes, so 20 cancelled slower ones.
          timeoutMinutes: 30,
          permissions: { contents: "read" },
        },
        {
          // The workflow security lint (zizmor), on its own: it downloads a
          // pinned binary, so the full check, which runs offline, leaves it out.
          id: "workflowLint",
          name: "Workflow lint (zizmor)",
          runsOn: "ubuntu-latest",
          timeoutMinutes: 10,
          permissions: { contents: "read" },
          steps: [{ name: "Lint the workflows", run: "./zuke lintWorkflows" }],
        },
        {
          // The browser checks (web/e2e/check.ts), on their own: they need Google
          // Chrome, which the runner image has and a worker's sandbox may not.
          // When the check fails, the screenshots that do not match go up as the
          // `webshots` artifact, which `./zuke webshots` downloads.
          id: "web",
          name: "Web checks (layout and accessibility)",
          runsOn: "ubuntu-latest",
          timeoutMinutes: 15,
          permissions: { contents: "read" },
          steps: [
            { name: "Web checks", run: "./zuke webcheck" },
            {
              name: "Upload the screenshots that do not match",
              if: "failure()",
              uses: UPLOAD_ARTIFACT,
              with: { name: "webshots", path: "dist/webshots/", "if-no-files-found": "ignore", "retention-days": "7", overwrite: "true" },
            },
          ],
        },
        {
          // The sandbox Klyro supplies, tried for real on Linux, on its own: it
          // needs bubblewrap, and an rg to start in it, so the full check's runner
          // stays as it is. No setting is loosened: Ubuntu 26.04 lets its own
          // bwrap make namespaces.
          // `required` makes a runner that refuses a sandbox fail the tests.
          id: "sandboxLinux",
          name: "Sandbox on Linux",
          runsOn: "ubuntu-latest",
          timeoutMinutes: 10,
          permissions: { contents: "read" },
          steps: [
            { name: "Install bubblewrap and ripgrep", run: "sudo apt-get update\nsudo apt-get install --yes bubblewrap ripgrep" },
            { name: "Try the sandbox", run: "./zuke sandboxLive", env: { KLYRO_SANDBOX_LIVE: "required" } },
          ],
        },
        {
          // Makes the proof of a pull request (`klyro prove`) at its head commit
          // and keeps the result file as the `klyro-proof` artifact. It sets no
          // status, and any outcome is a success: only a missing result fails it.
          // It runs the pull request's code, so it holds no secret.
          id: "proof",
          name: "Proof (tests depend on the change)",
          runsOn: "ubuntu-latest",
          if: "github.event_name == 'pull_request'",
          timeoutMinutes: 50,
          permissions: { contents: "read" },
          steps: [
            { name: "Prove the change", run: "./zuke proveInCi" },
            {
              name: "Upload the result",
              uses: UPLOAD_ARTIFACT,
              // The name is CI_PROOF_FILE in src/quality/ci-proof.ts.
              with: { name: "klyro-proof", path: "${{ runner.temp }}/klyro-proof.json", "if-no-files-found": "error", "retention-days": "7", overwrite: "true" },
            },
          ],
        },
        {
          // Files an issue when a job of this run failed on main, or comments on
          // the open one. Not for a run someone cancelled: cancelled() is about the
          // whole run. A cancelled job counts here because a timeout reads as one.
          // When the macOS job gets no runner, GitHub concludes that job
          // `cancelled` but the run `failure` (runs 51130543101, 51130992190 and
          // 51131974629), so cancelled() is false and another job's failure is
          // still reported. On its own the lost job starts no report: `needs` gives
          // it neither `failure` nor `cancelled` (run 51140057795, attempt 1,
          // skipped this job under always()). Should GitHub change that, the target
          // drops the job. The clerk re-runs it (src/pipeline/macos-rerun.ts). Klyro's own repository only: nobody watches a fork's main.
          id: "reportFailure",
          name: "Report a failed main",
          runsOn: "ubuntu-latest",
          // Every other job, so that a new one is never forgotten: test/workflows.test.ts compares the lists.
          // `proof` is always skipped on main, so it never causes a report.
          needs: ["check", "checkMacos", "workflowLint", "web", "sandboxLinux", "proof"],
          if: "!cancelled() && github.repository == 'klyro-sh/klyro' && github.event_name == 'push' && github.ref == 'refs/heads/main' && (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled'))",
          timeoutMinutes: 10,
          permissions: { actions: "read", contents: "read", issues: "write" },
          steps: [{ name: "File the issue", run: "./zuke reportMainFailure", env: { GH_TOKEN: "${{ github.token }}" } }],
        },
      ],
    },
  });

  /**
   * Writes .github/workflows/scorecard.yml: the OpenSSF Scorecard, which
   * scores the repository's supply-chain practices and publishes the score the
   * README's badge shows. It runs on main and weekly, never on a pull request.
   * With publish_results on, the Scorecard API accepts a run only when its job
   * uses nothing but a few approved actions, so the job checks out with
   * actions/checkout instead of the Zuke prelude, runs no build, and alone
   * holds `id-token: write`, which signs the published result.
   * test/workflows.test.ts rule (f) holds it to that.
   */
  scorecardWorkflow = cicd({
    provider: "github",
    pipeline: {
      name: "Scorecard",
      triggers: { push: ["main"], schedule: [{ cron: "30 3 * * 1" }] },
      permissions: { contents: "read" },
      concurrency: { group: "scorecard-${{ github.ref }}", cancelInProgress: true },
      jobs: [
        {
          id: "analysis",
          name: "Scorecard analysis",
          runsOn: "ubuntu-latest",
          timeoutMinutes: 15,
          permissions: { contents: "read", "id-token": "write" },
          harden: false,
          checkout: false,
          bootstrap: false,
          steps: [
            {
              name: "Check out",
              uses: { ref: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", version: "v7.0.1" },
              with: { "persist-credentials": "false" },
            },
            {
              name: "Run the Scorecard and publish its result",
              uses: { ref: "ossf/scorecard-action@23f22cd43608bae7a1f1fa2603d7314dee9538a5", version: "v2.6.0" },
              with: {
                results_file: "results.sarif",
                results_format: "sarif",
                publish_results: "true",
                fail_on_publish_error: "true",
              },
            },
          ],
        },
      ],
    },
  });

  /**
   * Writes .github/workflows/website.yml: on every push to main, opens the
   * pull request that brings klyro.sh's docs and reference up to date. It has
   * a file of its own because it holds the klyro-worker-bee App's key, and
   * ci.yml runs on pull requests, where no job may name a secret. A run that
   * waits is replaced by a newer one, and none is cancelled half-way.
   */
  websiteWorkflow = cicd({
    provider: "github",
    pipeline: {
      name: "Website",
      bootstrap: { action: ZUKE_PRELUDE },
      triggers: { push: ["main"] },
      permissions: { contents: "read" },
      concurrency: { group: "website", cancelInProgress: false },
      // The changelog's dates come from the commits that added its entries.
      checkout: { fetchDepth: 0 },
      jobs: [
        {
          id: "sync",
          name: "Sync the website",
          runsOn: "ubuntu-latest",
          if: "github.repository == 'klyro-sh/klyro'",
          timeoutMinutes: 15,
          permissions: { contents: "read" },
          harden: { egress: "block", allowedEndpoints: BUILD_ENDPOINTS },
          steps: [
            {
              // The App's key stays in this step: the build and its dependencies get a token for the website alone.
              name: "Mint a token for the website's repository",
              id: "token",
              uses: { ref: "actions/create-github-app-token@acaece7d8da19e4b5d04e168913c70a76932682e", version: "v3.5.0" },
              with: {
                "app-id": "${{ secrets.WORKER_BEE_APP_ID }}",
                "private-key": "${{ secrets.WORKER_BEE_APP_KEY }}",
                owner: "klyro-sh",
                repositories: "klyro-sh.github.io",
                "permission-contents": "write",
                "permission-pull-requests": "write",
              },
            },
            {
              name: "Open the website's pull request",
              run: "./zuke syncWebsite",
              env: { WEBSITE_TOKEN: "${{ steps.token.outputs.token }}" },
            },
          ],
        },
      ],
    },
  });

  /**
   * Writes .github/workflows/release.yml: on a pushed `v*` tag, checks the
   * tag, builds the release's files from it, and publishes them as a GitHub
   * release with build provenance. A name outside vX.Y.Z fails in the check,
   * so the owner sees it. Only `publish` may write, so it checks out nothing
   * and runs no code of this repository or of a package: it treats the built
   * files as data. test/workflows.test.ts rule (g) holds it to that, and
   * docs/releasing.md says what the owner does before and after.
   */
  releaseWorkflow = new TagPushFile({
    provider: "github",
    path: ".github/workflows/release.yml",
    pipeline: {
      name: "Release",
      // Tags, not branches: TagPushFile renders this pattern under `tags:`.
      triggers: { push: ["v*"] },
      permissions: { contents: "read" },
      concurrency: { group: "release-${{ github.ref }}", cancelInProgress: false },
      bootstrap: { action: ZUKE_PRELUDE },
      jobs: [
        {
          id: "check",
          name: "Check the tag",
          runsOn: "ubuntu-latest",
          if: "github.repository == 'klyro-sh/klyro'",
          timeoutMinutes: 15,
          permissions: { contents: "read" },
          // The check asks whether the tag's commit is on main.
          checkout: { fetchDepth: 0 },
          outputs: { tagObject: "${{ steps.tag.outputs.tagObject }}" },
          steps: [{ name: "Check the tag", id: "tag", run: "./zuke releaseCheck" }],
        },
        {
          id: "build",
          name: "Build the release's files",
          runsOn: "ubuntu-latest",
          needs: ["check"],
          timeoutMinutes: 15,
          permissions: { contents: "read" },
          steps: [
            { name: "Build the files", run: "./zuke releaseAssets" },
            {
              name: "Hand the files to the publish job",
              uses: UPLOAD_ARTIFACT,
              // overwrite, so that a re-run of this job can upload again.
              with: { name: "release", path: "dist/release/", "if-no-files-found": "error", overwrite: "true" },
            },
          ],
        },
        {
          id: "publish",
          name: "Publish the release",
          runsOn: "ubuntu-latest",
          needs: ["check", "build"],
          timeoutMinutes: 10,
          permissions: { contents: "write", "id-token": "write", attestations: "write" },
          harden: false,
          checkout: false,
          bootstrap: false,
          steps: [
            {
              name: "Take the built files",
              uses: { ref: "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333", version: "v8.0.2" },
              with: { name: "release", path: RELEASE_FOLDER },
            },
            {
              name: "Refuse a changed tag or a second release",
              shell: "bash",
              run: REFUSE_RELEASED_TAG,
              env: { GH_TOKEN: "${{ github.token }}", TAG_OBJECT: "${{ needs.check.outputs.tagObject }}" },
            },
            {
              name: "Sign the build provenance",
              id: "attest",
              uses: { ref: "actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6", version: "v4.2.2" },
              with: {
                "subject-path": ["dist.sha256", "sbom.cdx.json", "cbom.cdx.json"].map((name) => `${RELEASE_FOLDER}/klyro-\${{ github.ref_name }}-${name}`).join("\n"),
              },
            },
            {
              name: "Create the release",
              shell: "bash",
              run: CREATE_RELEASE,
              env: { GH_TOKEN: "${{ github.token }}", TAG_OBJECT: "${{ needs.check.outputs.tagObject }}", BUNDLE: "${{ steps.attest.outputs.bundle-path }}" },
            },
          ],
        },
      ],
    },
  });

  audit = target()
    .description("Fail on dependencies with high or critical vulnerabilities, or, on CI, a missing or invalid registry signature")
    .executes(() => auditDependencies(EnvTasks.get("GITHUB_ACTIONS")));

  typecheck = target()
    .description("Type-check sources, tests, the web app and the build itself")
    .executes(async () => {
      await TscTasks.tsc((s) => s.project("tsconfig.json").noEmit());
      await TscTasks.tsc((s) => s.project("web/tsconfig.json").noEmit());
      await TscTasks.tsc((s) => s.project("web/e2e/tsconfig.json").noEmit());
    });

  test = target()
    .description("Run the test suite")
    .executes(() => VitestTasks.run());

  /** Skips where the system refuses any sandbox, as a worker's does, unless KLYRO_SANDBOX_LIVE is `required`. The verbose reporter names every test in CI's log. */
  sandboxLive = target()
    .description("Run only the tests that start a real sandbox (test/process-sandbox-live.test.ts), each named in the output")
    .executes(() => VitestTasks.run((s) => s.args("test/process-sandbox-live.test.ts", "--reporter=verbose")));

  /**
   * The test command `klyro prove` runs on Klyro's own PRs (.klyro/proof.json).
   * The suites in test/local-port-suites.json start a real HTTP server, and a
   * worker's sandbox refuses to bind a local port, so the proof leaves them
   * out. `test` and CI's Full check still run every suite. It stops at the
   * first failure: a proof needs only one, and a head that passes has run them all.
   */
  proof = target()
    .description("Run the tests klyro prove runs: every suite but those in test/local-port-suites.json, which bind a local port")
    .executes(async () => {
      // One "--exclude" per suite in test/local-port-suites.json; test/proof.test.ts unit-tests the argv.
      // Node runs build.ts with type stripping, which needs the .ts suffix; tsc reads the types through the .js path.
      const suites = (await import("./test/local-port-suites" + ".ts")) as typeof import("./test/local-port-suites.js");
      const excludes = suites.proofExcludeArgs(await suites.readLocalPortSuites());
      await VitestTasks.run((s) => s.args(...excludes, "--bail=1"));
    });

  compile = target()
    .description("Compile src/ to dist/ and stamp dist/build.json with the commit it was built from")
    .executes(async () => {
      await TscTasks.tsc((s) => s.project("tsconfig.build.json"));
      // The linked `klyro` command runs dist/bin.js itself, so it needs the execute bit tsc leaves off.
      await markExecutable("dist/bin.js");
      // `klyro update` and `klyro doctor` read the stamp to tell a stale build.
      const git = await gitInfo();
      await FileTasks.writeText("dist/build.json", `${JSON.stringify({ commit: git.commit, dirty: git.dirty })}\n`);
    });

  /** Loads the compiled module, as releaseCheck does: Node cannot load a source file whose imports end in .js. */
  proveInCi = target()
    .description("CI only: run klyro prove on the head of the run's pull request and leave the result file under RUNNER_TEMP")
    .dependsOn(this.compile)
    .executes(async () => {
      const { proveInCi } = (await import("./dist/quality/ci-proof" + ".js")) as typeof import("./src/quality/ci-proof.js");
      const { runProcess } = (await import("./dist/exec" + ".js")) as typeof import("./src/exec.js");
      await proveInCi({ root: process.cwd(), run: runProcess, env: process.env, out: (line) => console.log(line) });
    });

  ui = target()
    .description("Build the web app (web/) into dist/ui, which `klyro inbox serve` serves")
    .executes(async () => {
      await ViteTasks.build((s) => s.config("web/vite.config.ts"));
      await assertFileExists("dist/ui/index.html");
      // The theme script must run before first paint (docs/design.md): before every stylesheet and module script.
      await assertFileExists("dist/ui/theme.js");
      // The font's licence travels with it: Vite bundles the font, not the text beside it.
      await FileTasks.copy("web/src/fonts/OFL.txt", "dist/ui/OFL.txt");
      await assertFileExists("dist/ui/OFL.txt");
      const order = (await import("./web/theme-order" + ".ts")) as typeof import("./web/theme-order.js");
      const problem = order.themeScriptOrderProblem(await FileTasks.readText("dist/ui/index.html"));
      if (problem !== undefined) throw new Error(`dist/ui/index.html: ${problem}`);
    });

  /**
   * The API's OpenAPI 3.1 document, generated from the server's route table
   * and zod schemas, for clients such as the Flutter app to generate code
   * from. The test suite fails while the committed file is stale.
   */
  openapi = target()
    .description("Write api/openapi.json from the server's API routes and schemas")
    .dependsOn(this.compile)
    .executes(() => NodeTasks.run((s) => s.script("dist/bin.js").scriptArgs("api", "openapi", "--out", "api/openapi.json")));

  /** The website's files, from the compiled commands and settings (website/docs.ts). */
  async #website(): Promise<Map<string, string>> {
    if (await isShallowClone()) throw new Error("the website's changelog needs the full history: run `git fetch --unshallow` first");
    const docs = (await import("./website/docs" + ".ts")) as typeof import("./website/docs.js");
    const { buildProgram } = (await import("./dist/cli" + ".js")) as typeof import("./src/cli.js");
    const { SETTINGS_HELP } = (await import("./dist/web/shared-settings-help" + ".js")) as typeof import("./src/web/shared-settings-help.js");
    const { readEntry } = (await import("./dist/changelog" + ".js")) as typeof import("./src/changelog.js");
    const log = await GitTasks.log((s) => s.args(...docs.CHANGELOG_LOG).quiet());
    return docs.renderWebsite({ root: process.cwd(), program: buildProgram(), settings: SETTINGS_HELP, readEntry, changelogLog: log.stdout });
  }

  websiteDocs = target()
    .description("Write the docs and reference klyro.sh shows into dist/website/, to look at them before they are published")
    .dependsOn(this.compile)
    .executes(async () => {
      const files = await this.#website();
      await FileTasks.remove("dist/website", { recursive: true });
      for (const [path, text] of files) {
        await FileTasks.createDirectory(dirname(join("dist/website", path)));
        await FileTasks.writeText(join("dist/website", path), text);
      }
      console.log(`Wrote ${files.size} files to dist/website/.`);
    });

  syncWebsite = target()
    .description("CI only: open the pull request that brings klyro.sh's docs and reference up to date, and queue its merge")
    .dependsOn(this.compile)
    .executes(async () => {
      const docs = (await import("./website/docs" + ".ts")) as typeof import("./website/docs.js");
      const sync = (await import("./website/sync" + ".ts")) as typeof import("./website/sync.js");
      await sync.syncWebsite(docs.GENERATED, { env: (name) => EnvTasks.get(name), render: () => this.#website() });
    });

  smoke = target()
    .description("Run the compiled CLI to prove dist/ starts")
    .dependsOn(this.compile, this.ui)
    .executes(async () => {
      await NodeTasks.run((s) => s.script("dist/bin.js").scriptArgs("--version"));
      await NodeTasks.run((s) => s.script("dist/bin.js").scriptArgs("config", "path"));
    });

  /**
   * The browser checks of the built web app (web/e2e/check.ts): every view in
   * the installed Google Chrome, in both themes at three widths, served
   * in-process with no port bound. CI's web job runs it; it is not part of the
   * full check, because a worker's sandbox cannot be relied on to start Chrome.
   * ProcessTasks.run returns a non-zero exit in `code` rather than throwing.
   */
  webcheck = target()
    .description("Open every view in Chrome, in both themes at 360, 768 and 1280px, and fail on layout overflow, overlap, an axe violation or a page error")
    .dependsOn(this.compile, this.ui)
    .executes(async () => {
      const { code } = await ProcessTasks.run(process.execPath, (s) => s.args("web/e2e/check.ts"));
      if (code !== 0) throw new Error(`webcheck failed (exit ${code}); the lines above name each problem`);
    });

  webshotsFrom = parameter("A folder holding a downloaded webshots artifact; skips gh").flag("--from");

  /**
   * Copies the screenshots the newest ci.yml run of HEAD uploaded (its
   * `webshots` artifact) into web/e2e/screenshots/ (web/e2e/fetch-shots.ts),
   * so a worker on macOS commits baselines made on Linux in CI. It is not part
   * of the full check, and needs `gh` 2.63.1 or later logged in to the repo.
   * `--from <dir>` takes a folder holding the unpacked artifact and runs no
   * `gh` command: a Klyro worker gets it with
   * `klyro worker artifact <run> webshots` and `unzip`, anyone else with
   * `gh run download` of `gh` 2.63.1 or later.
   */
  webshots = target()
    .description("Copy the screenshots the newest CI run of HEAD uploaded into web/e2e/screenshots/ (needs gh)")
    .executes(async () => {
      const from = this.webshotsFrom.value;
      const { code } = await ProcessTasks.run(process.execPath, (s) => s.args("web/e2e/fetch-shots.ts", ...(from === undefined ? [] : ["--from", from])));
      if (code !== 0) throw new Error(`webshots failed (exit ${code})`);
    });

  /**
   * The setup wizard (src/setup/main.ts) for a new machine: tools, PATH,
   * settings, scheduled jobs, doctor, passkey, a first track and Tailscale,
   * each skipped when already in place. Run it with `./zuke setup`; it is not
   * part of the full check. It runs through ProcessTasks, not NodeTasks:
   * NodeTasks captures the child's stdout, and the wizard needs the terminal.
   * Ctrl-C stops a program the wizard runs, or the wizard (`runAtTerminal`).
   */
  setup = target()
    .description("Set up Klyro on this machine with a step-by-step wizard (needs a terminal)")
    .dependsOn(this.smoke)
    .executes(async () => {
      await runAtTerminal("dist/setup/main.js");
    });

  /**
   * The trial of a track author on the real Claude Code (SPEC.md "The author
   * role", src/runtimes/claude-code/author-trial/main.ts). Only the owner runs
   * it, in a terminal: a Klyro session is refused, and neither the full check
   * nor a CI job has it. It fails unless every point holds.
   */
  authorTrial = target()
    .description("Try a track author's launch on the real Claude Code, with disposable files (only the owner, in a terminal on macOS)")
    .dependsOn(this.compile)
    .executes(async () => {
      await runAuthorTrial();
    });

  /**
   * Every PR leaves a line for the owner in changes/, which the web app's
   * Updates page lists before they update. The test suite checks each entry's
   * format; this checks that a pull request adds one, unless Dependabot opened
   * it.
   */
  changelog = target()
    .description("On a pull request, fail unless it adds a changelog entry under changes/ or Dependabot opened it")
    .executes(() => checkChangelogEntry(EnvTasks.get("GITHUB_BASE_REF"), EnvTasks.get("GITHUB_EVENT_PATH")));

  // --- AI review -----------------------------------------------------------
  //
  // Two reviewers, security and code quality, gate the `review` target, which
  // .github/workflows/ai-review.yml runs on every pull request. They run on
  // the Claude subscription (CLAUDE_CODE_OAUTH_TOKEN, from `claude
  // setup-token`) through the Claude Code CLI, with OpenAI (OPENAI_API_KEY) as
  // the fallback when the subscription cannot. With neither key set, as on a
  // local run, each review is skipped and says so. They are not part of the
  // full check.

  claudeCodeToken = parameter("Claude subscription token (claude setup-token) for the AI review")
    .secret()
    .env("CLAUDE_CODE_OAUTH_TOKEN");

  openaiKey = parameter("OpenAI API key, the AI review's fallback").secret().env("OPENAI_API_KEY");

  /**
   * A runaway guard shared by both reviewers. Reviews of a diff near 60,000
   * tokens have spent up to 537,000; most spend far less. The costliest review
   * of a diff at the `maxDiffTokens` below may still reach it.
   */
  aiBudget = budget((b) => b.maxTokens(800_000));

  /**
   * The klyro-worker-bee GitHub App the reviews post as. Absent locally and on a
   * fork's run, where the reviews post as github-actions[bot] instead.
   */
  botAppId = parameter("GitHub App id of klyro-worker-bee").env("WORKER_BEE_APP_ID");
  botAppKey = parameter("Private key (PEM) of klyro-worker-bee").secret().env("WORKER_BEE_APP_KEY");

  /**
   * The token both reviewers post with: the App's, minted once per run, pinned
   * to this repository and narrowed to what a review does. `contents: write`
   * is what lets it resolve the review threads it answers; GitHub refuses that
   * to the Actions token. GITHUB_TOKEN when the App's credentials are absent.
   */
  reviewToken = GhTasks.appTokenSource((s) =>
    s
      .app(this.botAppId, this.botAppKey)
      .repository("klyro-sh/klyro")
      .permission("pull-requests", "write")
      .permission("issues", "write")
      .permission("contents", "write"),
  );

  /**
   * The settings both reviewers share, so they cannot drift apart.
   * On a pull request, the run a push starts and the one a `@klyro-worker-bee
   * review` comment starts both run the base's build with the App's key and
   * read the pull request as data. A clean review approves it as klyro-worker-bee
   * and open findings request changes; that approval is the one the `main`
   * ruleset requires. Klyro's clerk counts the approval too: on a track with
   * `auto_merge` on a green PR merges on the AI review alone; with it off (the
   * default) the clerk asks the owner first.
   */
  #reviewer(r: Reviewer): Reviewer {
    const configured = (
      r
        .provider("claude-code")
        .apiKey(this.claudeCodeToken)
        .effort("high")
        .fallback((f) => f.provider("openai").apiKey(this.openaiKey))
        .budget(this.aiBudget)
        .skipIfKeyMissing()
        .onError("warn")
        .comment("append")
        .commentToken(this.reviewToken)
        // The Claude Code CLI is not handed the App's credentials.
        .withholdEnv(this.botAppId, this.botAppKey)
        // A run in CI sets ZUKE_REVIEW_PR and reviews that PR instead.
        .diff((d) => d.base(EnvTasks.get("ZUKE_REVIEW_BASE") ?? `origin/${reviewBaseBranch()}`))
        .maxDiffTokens(90_000)
        // Read from the diff base, so a PR cannot rewrite the rules it is judged by.
        .conventionsFile("AGENTS.md")
        .fileContext()
        .verify()
        // Each finding is a thread on its line; `@klyro-worker-bee review` re-runs the
        // review and `@klyro-worker-bee accept <id> <reason>` accepts a finding.
        .discussion((d) => d.threads().commands("@klyro-worker-bee"))
    );
    // Only a run in CI (ZUKE_REVIEW_PR set) has the App's key; a local one never decides.
    return EnvTasks.get("ZUKE_REVIEW_PR") === undefined ? configured : configured.approve((a) => a.requestChanges(true));
  }

  securityReview = securityReviewer((r) => this.#reviewer(r));

  generalReview = genericReviewer((r) => this.#reviewer(r));

  reviewBase = target()
    .description("Fetch the base branch the AI review diffs against")
    .executes(async () => {
      const branch = reviewBaseBranch();
      // Only a clone that is already shallow (CI's checkout) fetches one commit deep. In a
      // full clone, such as Klyro's shared clone under a worker's worktree, `--depth 1`
      // would make it shallow and cut the history `git merge-base` and `klyro prove` need.
      const shallow = await isShallowClone();
      // Forced (`+`): a shallow fetch is not a fast-forward of the checkout's own copy.
      // A failed fetch does not fail the review: it diffs against whatever base is already present.
      const { code } = await GitTasks.fetch((s) => {
        const fetch = s.remote("origin").refspec(`+${branch}:refs/remotes/origin/${branch}`).noTags().noThrow().quiet();
        return shallow ? fetch.depth(1) : fetch;
      });
      console.log(
        code === 0
          ? `Fetched origin/${branch} for the review diff.`
          : `Could not fetch origin/${branch} (exit ${code}); the review diffs against whatever base is already present.`,
      );
    });

  /**
   * Marking a pull request ready starts a run of its own. That run skips the
   * reviewers when the App already approved exactly this head, the base branch
   * was never changed and nobody asked the reviewer for anything since: a
   * second look at the same code could only take the approval back. The
   * approval's body is compared too, because GitHub moves an older approval to
   * the new head after a clean merge of the base branch, and only the body
   * still names the commit that was reviewed. Any other run, and any fact that
   * cannot be read, means a review (`needsReview`), except that a run a push
   * or a change of the pull request starts skips the reviewers while the pull
   * request conflicts with its base branch (`conflictsWithBase`).
   */
  review = target()
    .description("AI review of the diff against the PR's base branch, main locally (security and code quality); needs a model key")
    .dependsOn(this.reviewBase)
    .onlyWhen(async () => {
      const env = (name: string) => EnvTasks.get(name);
      const trigger = await readTrigger(env);
      return (await needsReview(trigger, env, fetch)) && !(await conflictsWithBase(trigger, env, fetch));
    })
    .validateBefore(this.securityReview, this.generalReview)
    .executes(() => {});

  /**
   * Writes .github/workflows/ai-review.yml from the reviewers above: a job on
   * every push to a pull request, and one that a `@klyro-worker-bee` command comment
   * from someone with push access starts.
   *
   * Both hold the App's credentials and the model keys, so neither runs the
   * pull request's code: the push job runs on `pull_request_target`, from the
   * base's checkout, with the PR fetched as data (`push: "trusted"`). A PR
   * cannot change the reviewer that approves it or mint a token to approve
   * itself, and a change to the reviewers here takes effect once it is merged.
   * The push job approves only when the PR's author and everyone who pushed its
   * branch have write access, and never reviews a fork's PR. A command cancels
   * a review still running on the PR, so one runs at a time. Egress is blocked
   * to the hosts the launcher and npm need, plus each reviewer's provider host,
   * which the generator adds.
   */
  aiReview = aiReviewWorkflow({
    reviewers: [this.securityReview, this.generalReview],
    baseBranch: "main",
    fetchBase: false,
    // Runs the base's build, never the PR's, so it may hold the App's key and approve.
    push: "trusted",
    command: (c) => c.secrets(this.botAppId, this.botAppKey),
    egress: "block",
    allowedEndpoints: BUILD_ENDPOINTS,
    pins: (action) => {
      if (action !== ZUKE_ACTION) throw new Error(`no pin for ${action}`);
      return ZUKE_PRELUDE;
    },
  });

  /**
   * The cryptographic bill of materials: src/crypto/inventory.ts as CycloneDX
   * 1.6 JSON in dist/cbom.cdx.json (docs/security/crypto-policy.md). Both
   * files load with Node's type stripping, as the proof target loads its
   * suite list, so this needs no compile and no dependency.
   */
  cbom = target()
    .description("Write dist/cbom.cdx.json, the cryptographic bill of materials, from src/crypto/inventory.ts")
    .executes(() => writeCbom("dist/cbom.cdx.json"));

  /**
   * One sentence per line in the documents of src/markdown-lines.ts, which
   * loads with Node's type stripping, as the cbom target's files do. No other
   * target depends on this one: test/markdown-lines.test.ts only checks them.
   */
  reflow = target()
    .description("Rewrite the documents of SENTENCE_PER_LINE (src/markdown-lines.ts) with one sentence per line, and print which changed")
    .executes(() => reflowDocuments("."));

  /** Checks the pushed tag a release is built from. It loads the compiled module: Node cannot load src/release.ts, whose imports end in .js. */
  releaseCheck = target()
    .description("Fail unless GITHUB_REF_NAME names a signed release tag on main whose commit is checked out")
    .dependsOn(this.compile)
    .executes(async () => {
      const { checkReleaseTag } = (await import("./dist/release" + ".js")) as typeof import("./src/release.js");
      const { runProcess } = (await import("./dist/exec" + ".js")) as typeof import("./src/exec.js");
      const { resolvePaths } = (await import("./dist/paths" + ".js")) as typeof import("./src/paths.js");
      const { stateDir } = resolvePaths();
      await releaseCheck((name) => EnvTasks.get(name), (tag) => checkReleaseTag({ root: process.cwd(), run: runProcess, stateDir, env: process.env }, tag));
    });

  /** The files a release carries. Run it twice on one clean commit to compare two builds. */
  releaseAssets = target()
    .description("Write a release's files to dist/release/: the SHA-256 of every built file, the SBOM and the CBOM")
    .dependsOn(this.compile, this.ui)
    .executes(async () => {
      const files = await writeReleaseAssets(async () => {
        const sbom = await NpmTasks.sbom((s) => s.sbomFormat("cyclonedx").sbomType("application").packageLockOnly().quiet());
        return sbom.stdout;
      });
      for (const file of files) console.log(`Wrote ${file}`);
    });

  /**
   * The workflow security lint CI's workflowLint job runs. It downloads a
   * pinned zizmor build, so it is not part of the full check.
   */
  lintWorkflows = target()
    .description("Lint .github/workflows and Dependabot's config with zizmor (downloads a pinned, hash-checked build)")
    .executes(() => lintWorkflows());

  reportMainFailure = target()
    .description("CI only: file an issue for the jobs that failed in this run on main, or comment on the open one")
    .executes(() => reportMainFailure());

  /** The full check: what CI runs on every push and pull request. */
  default = target()
    .description("Full check: audit, typecheck, test, compile, build the web app, smoke-test, the CBOM and, on a PR, the changelog entry")
    .dependsOn(this.audit, this.typecheck, this.test, this.smoke, this.cbom, this.changelog)
    .executes(() => {});
}

await run(KlyroBuild);
