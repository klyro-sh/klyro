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
 * `reportedNames` reads what a report names, for the clerk
 * (src/pipeline/main-failure.ts).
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

/** What `reportMainFailure` puts after the report in the text of a new issue whose macOS job failed. */
export const MACOS_NOTE = "\n\nThe macOS check runs only on `main`, so this failure may come from an earlier merge whose macOS job got no runner.";

const MAX_JOBS = 20;
const FIRST = /^CI failed on `main` at [0-9a-f]{40}\.$/;
const JOB = /^- \[([^\]]+)\]\(([^()\s]+)\): (?:failed|timed out|cancelled while it ran, most likely a timeout)$/;
const FILE = /^ {2}- `([^`]+)`$/;
const MORE_FILES = /^ {2}- and ([1-9][0-9]*) more$/;
const JOB_PATH = /^([0-9]+)\/job\/[0-9]+$/;
const RUN = /^Run: (\S+)$/;
const RUN_PATH = /^([0-9]+)\/attempts\/[0-9]+$/;

/** `issue` is the issue the comment is on. White space at the end of the text does not matter. */
export const isFailureReport = (text: string, issue: TicketRef): boolean => readReport(text, issue) !== undefined;

/**
 * What a report names, each once and sorted: for each job its test files, or
 * the job itself when it has none. Undefined for a text that is no report. The
 * text of an issue may end with the note on macOS, which is no part of the form;
 * a comment may not, as `isFailureReport` refuses it too.
 */
export function reportedNames(text: string, issue: TicketRef, from: "issue" | "comment" = "issue"): string[] | undefined {
  const whole = text.trimEnd();
  const hasNote = from === "issue" && whole.endsWith(MACOS_NOTE);
  const jobs = readReport(hasNote ? whole.slice(0, -MACOS_NOTE.length) : whole, issue);
  return jobs && [...new Set(jobs.flatMap(({ name, files }) => (files.length > 0 ? files : [name])))].sort();
}

interface ReportedJob {
  readonly name: string;
  readonly files: string[];
}

/** The jobs of a report with their test files, or undefined for a text that is none. */
function readReport(text: string, issue: TicketRef): ReportedJob[] | undefined {
  const lines = text.trimEnd().split("\n");
  if (!FIRST.test(lines[0] ?? "") || lines[1] !== "" || lines.at(-2) !== "") return undefined;
  const runs = ticketUrl(issue).replace(/\/issues\/[0-9]+$/, "/actions/runs/").toLowerCase();
  /** The run a link names, or undefined for a link to anything else. */
  const runOf = (url: string | undefined, path: RegExp): string | undefined =>
    url?.toLowerCase().startsWith(runs) === true ? path.exec(url.slice(runs.length))?.[1] : undefined;
  const run = runOf(RUN.exec(lines.at(-1) ?? "")?.[1], RUN_PATH);
  if (run === undefined) return undefined;
  const jobs: ReportedJob[] = [];
  /** Whether `and <n> more` ended the names under the job the loop is at. */
  let ended = false;
  for (const line of lines.slice(2, -2)) {
    const [, name, link] = JOB.exec(line) ?? [];
    if (name !== undefined) {
      if (!CI_JOBS.includes(name) || runOf(link, JOB_PATH) !== run || jobs.length === MAX_JOBS) return undefined;
      jobs.push({ name, files: [] });
      ended = false;
      continue;
    }
    const files = jobs.at(-1)?.files;
    if (files === undefined || ended) return undefined;
    if (files.length === MAX_FAILED_FILES && Number(MORE_FILES.exec(line)?.[1]) <= MAX_MORE_FILES) {
      ended = true;
      continue;
    }
    const file = FILE.exec(line)?.[1];
    if (file === undefined || !isTestFilePath(file) || files.length === MAX_FAILED_FILES) return undefined;
    files.push(file);
  }
  return jobs.length > 0 ? jobs : undefined;
}
