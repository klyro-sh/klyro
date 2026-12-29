import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { Runner, RunResult } from "../exec.js";
import { firstOutputLine, quoted } from "../release-git.js";
import { othersLines } from "../text.js";
import { jsonProblem, schemaProblems } from "./problems.js";
import { parseProofResult, type ProofResult } from "./proof.js";
import { TURN_ENV, TURN_HELD } from "./prove-queue.js";
import { sha } from "./report.js";

/**
 * The body of the `proveInCi` target: this repo's CI makes the proof of a pull
 * request (SPEC "Quality gate", Proof) and leaves its result file for the
 * job's last step to upload. It sets no status. It needs a runner that is
 * thrown away afterwards: it leaves the worktree and the ref it makes.
 */

/** The result file's name under RUNNER_TEMP; the job in build.ts uploads it. */
export const CI_PROOF_FILE = "klyro-proof.json";

const HEAD_REF = "refs/klyro/proof-head";
const GIT_TIMEOUT_MS = 5 * 60_000;
/**
 * Under the job's 50 minutes: the output is printed only once `klyro prove`
 * ended, so a proof that hangs must be stopped before the job is, or the log
 * holds none of it.
 */
const PROVE_TIMEOUT_MS = 45 * 60_000;

/** What the target reads of GitHub's pull_request event. The branch fits what `klyro prove` takes after `origin/`, and is no option. */
const eventSchema = z.object({
  pull_request: z.object({
    number: z.number().int().positive(),
    head: z.object({ sha }),
    base: z.object({ ref: z.string().regex(/^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/, "must be a branch name of letters, digits and . _ / - only") }),
  }),
});

export interface CiProofDeps {
  /** The checkout, whose dist/ is built. */
  readonly root: string;
  readonly run: Runner;
  readonly env: NodeJS.ProcessEnv;
  readonly out: (line: string) => void;
}

const fail = (why: string): Error => new Error(`proveInCi: ${why}`);

async function readEvent(path: string | undefined): Promise<{ number: number; head: string; base: string }> {
  if (path === undefined || path === "") throw fail("GITHUB_EVENT_PATH is not set; the target runs only for a pull request in CI");
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw fail(error instanceof SyntaxError ? `the event file is ${jsonProblem(error)}` : "the event file at GITHUB_EVENT_PATH cannot be read");
  }
  const event = eventSchema.safeParse(raw);
  if (!event.success) throw fail(`the event file names no pull request this target can prove: ${schemaProblems(event.error).replaceAll("\n", " ")}`);
  const { number, head, base } = event.data.pull_request;
  return { number, head: head.sha, base: base.ref };
}

/** The result, or why there is none to keep. */
async function readResult(file: string, proved: RunResult): Promise<{ result: ProofResult } | { problem: string }> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return { problem: `klyro prove left no result file (exit ${proved.code}); its output is above` };
  }
  const parsed = parseProofResult(text);
  return "result" in parsed ? parsed : { problem: `the result file of klyro prove cannot be used: ${parsed.problems.join(" ").replaceAll("\n", " ")}` };
}

/** Lines as a Markdown code block that no run of backticks inside them can close. */
function codeBlock(lines: readonly string[]): string {
  const longest = Math.max(0, ...lines.flatMap((line) => line.match(/`+/g) ?? []).map((ticks) => ticks.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [`${fence}text`, ...lines, fence, ""].join("\n");
}

/** Proves the event's pull request at its head commit. Succeeds with any result file `parseProofResult` takes, whatever its outcome. */
export async function proveInCi(deps: CiProofDeps): Promise<void> {
  const { root, run, env, out } = deps;
  const { number, head, base } = await readEvent(env["GITHUB_EVENT_PATH"]);
  const temp = env["RUNNER_TEMP"] ?? "";
  if (!isAbsolute(temp)) throw fail("RUNNER_TEMP must be the full path of the runner's temporary folder");

  const git = async (...args: string[]): Promise<string> => {
    const result = await run("git", args, { cwd: root, env, timeoutMs: GIT_TIMEOUT_MS });
    if (result.code !== 0) throw fail(`git ${args[0]} failed (exit ${result.code}): ${quoted(firstOutputLine(result.stderr) ?? "it printed no reason")}`);
    return result.stdout.trim();
  };
  const isShallow = async (): Promise<boolean> => (await git("rev-parse", "--is-shallow-repository")) !== "false";

  await git("check-ref-format", "--branch", base);
  // CI checks out the merge commit, two commits deep; the proof needs the head and the whole history to its merge base.
  await git(
    "fetch",
    ...((await isShallow()) ? ["--unshallow"] : []),
    "--no-tags",
    "origin",
    `+refs/heads/${base}:refs/remotes/origin/${base}`,
    `+refs/pull/${number}/head:${HEAD_REF}`,
  );
  if (await isShallow()) throw fail("the clone is still shallow after the fetch, so the merge base could be wrong");
  const fetched = await git("rev-parse", "--verify", `${HEAD_REF}^{commit}`);
  if (fetched !== head) throw fail(`the pull request is at ${quoted(fetched)} now, not at this run's ${head}; the run of the newer commit proves it`);

  const worktree = join(await mkdtemp(join(temp, "klyro-proof-")), "worktree");
  await git("worktree", "add", "--detach", worktree, head);

  const file = join(temp, CI_PROOF_FILE);
  // Only this run's result may be there afterwards.
  await rm(file, { force: true });
  // Without the summary's path: the tests' own tools write reports of both runs to it, where a failure is expected.
  const { GITHUB_STEP_SUMMARY: summary, ...proveEnv } = env;
  out(`Proving pull request ${number} at ${head}. The log shows nothing more until both test runs ended, or for at most ${PROVE_TIMEOUT_MS / 60_000} minutes.`);
  const proved = await run(process.execPath, [join(root, "dist", "bin.js"), "prove", "--dir", worktree, "--base", `origin/${base}`, "--out", file], {
    cwd: root,
    env: { ...proveEnv, [TURN_ENV]: TURN_HELD },
    timeoutMs: PROVE_TIMEOUT_MS,
  });
  const read = await readResult(file, proved);
  const verdict = "result" in read ? [`Outcome: ${read.result.outcome}`, ...othersLines(`Reason: ${read.result.reason ?? "none given"}`)] : [];

  // The output holds lines of the pull request's own tests, and the runner obeys any line that starts with `::`.
  // The token is made only now, when none of that code runs any more.
  const token = randomUUID();
  out(`::stop-commands::${token}`);
  for (const line of [proved.stdout, proved.stderr, ...verdict].filter((text) => text.trim() !== "").flatMap((text) => othersLines(text.trimEnd()))) out(line);
  out(`::${token}::`);

  if ("problem" in read) throw fail(read.problem);
  if (summary !== undefined && summary !== "") await appendFile(summary, codeBlock(verdict));
}
