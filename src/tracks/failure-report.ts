/**
 * Whether a comment is the report of a failed `main` that `reportMainFailure`
 * in build.ts writes, for `klyro ticket text --trusted`. Every workflow of a
 * repository comments as the bot `github-actions`, so the login does not prove
 * what wrote a comment: the whole text has to have the report's form, line by
 * line, with every link in the issue's own repository and to one run. A mark
 * in the text would prove less, since a workflow that quotes others can quote
 * a mark. test/main-failure.test.ts holds this and the text of build.ts together.
 */
import { type TicketRef, ticketUrl } from "../refs.js";

/** The jobs of .github/workflows/ci.yml, which test/main-failure.test.ts holds equal: free text here would let a stranger's words through. */
export const CI_JOBS: readonly string[] = [
  "Full check (ubuntu-latest)",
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
const JOB_PATH = /^([0-9]+)\/job\/[0-9]+$/;
const RUN = /^Run: (\S+)$/;
const RUN_PATH = /^([0-9]+)\/attempts\/[0-9]+$/;

/** `issue` is the issue the comment is on. White space at the end of the text does not matter. */
export function isFailureReport(text: string, issue: TicketRef): boolean {
  const lines = text.trimEnd().split("\n");
  const jobs = lines.slice(2, -2);
  if (jobs.length === 0 || jobs.length > MAX_JOBS) return false;
  if (!FIRST.test(lines[0] ?? "") || lines[1] !== "" || lines.at(-2) !== "") return false;
  const runs = ticketUrl(issue).replace(/\/issues\/[0-9]+$/, "/actions/runs/").toLowerCase();
  /** The run a link names, or undefined for a link to anything else. */
  const runOf = (url: string | undefined, path: RegExp): string | undefined =>
    url?.toLowerCase().startsWith(runs) === true ? path.exec(url.slice(runs.length))?.[1] : undefined;
  const run = runOf(RUN.exec(lines.at(-1) ?? "")?.[1], RUN_PATH);
  if (run === undefined) return false;
  return jobs.every((line) => {
    const [, name, link] = JOB.exec(line) ?? [];
    return name !== undefined && CI_JOBS.includes(name) && runOf(link, JOB_PATH) === run;
  });
}
