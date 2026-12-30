/**
 * Whether a comment is the report of a failed `main` that `reportMainFailure`
 * in build.ts writes, for `klyro ticket text --trusted`. Every workflow of a
 * repository comments as the bot `github-actions`, so the login does not prove
 * what wrote a comment: the whole text has to have the report's form, line by
 * line, with every link in the issue's own repository and to one run. A mark
 * in the text would prove less, since a workflow that quotes others can quote
 * a mark. Under a job stand the test files that failed: their form is checked,
 * not that they exist, which an installed Klyro cannot know.
 * test/main-failure.test.ts holds this and the text of build.ts together.
 */
import { isTestFilePath, MAX_FAILED_FILES, MAX_MORE_FILES } from "../quality/failed-tests.js";
import { type TicketRef, ticketUrl } from "../refs.js";

/** The full check on Ubuntu; the one on macOS is `MACOS_JOB` (src/pipeline/macos-rerun.ts). */
export const UBUNTU_JOB = "Full check (ubuntu-latest)";

/** The jobs of .github/workflows/ci.yml, which test/main-failure.test.ts holds equal: free text here would let a stranger's words through. */
export const CI_JOBS: readonly string[] = [
  UBUNTU_JOB,
  "Full check (macos-latest)",
  "Workflow lint (zizmor)",
  "Web checks (layout and accessibility)",
  "Sandbox on Linux",
  "Proof (tests depend on the change)",
  "Report a failed main",
];

const MAX_JOBS = 20;
const FIRST = /^CI failed on `main` at [0-9a-f]{40}\.$/;
const JOB = /^- \[([^\]]+)\]\(([^()\s]+)\): (?:failed|timed out|cancelled while it ran, most likely a timeout)$/;
const FILE = /^ {2}- `([^`]+)`$/;
const MORE_FILES = /^ {2}- and ([1-9][0-9]*) more$/;
const JOB_PATH = /^([0-9]+)\/job\/[0-9]+$/;
const RUN = /^Run: (\S+)$/;
const RUN_PATH = /^([0-9]+)\/attempts\/[0-9]+$/;

/** `issue` is the issue the comment is on. White space at the end of the text does not matter. */
export function isFailureReport(text: string, issue: TicketRef): boolean {
  const lines = text.trimEnd().split("\n");
  if (!FIRST.test(lines[0] ?? "") || lines[1] !== "" || lines.at(-2) !== "") return false;
  const runs = ticketUrl(issue).replace(/\/issues\/[0-9]+$/, "/actions/runs/").toLowerCase();
  /** The run a link names, or undefined for a link to anything else. */
  const runOf = (url: string | undefined, path: RegExp): string | undefined =>
    url?.toLowerCase().startsWith(runs) === true ? path.exec(url.slice(runs.length))?.[1] : undefined;
  const run = runOf(RUN.exec(lines.at(-1) ?? "")?.[1], RUN_PATH);
  if (run === undefined) return false;
  let jobs = 0;
  /** The names under the job the loop is at, and whether `and <n> more` ended them. */
  let files = 0;
  let ended = false;
  for (const line of lines.slice(2, -2)) {
    const [, name, link] = JOB.exec(line) ?? [];
    if (name !== undefined) {
      if (!CI_JOBS.includes(name) || runOf(link, JOB_PATH) !== run || ++jobs > MAX_JOBS) return false;
      files = 0;
      ended = false;
      continue;
    }
    if (jobs === 0 || ended) return false;
    if (files === MAX_FAILED_FILES && Number(MORE_FILES.exec(line)?.[1]) <= MAX_MORE_FILES) {
      ended = true;
      continue;
    }
    const file = FILE.exec(line)?.[1];
    if (file === undefined || !isTestFilePath(file) || ++files > MAX_FAILED_FILES) return false;
  }
  return jobs > 0;
}
