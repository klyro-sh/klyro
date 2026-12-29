/**
 * The names of the test files that failed, read from the log of a CI job, for
 * the report of a failed `main` (`reportMainFailure` in build.ts). A log holds
 * whatever a test or a dependency prints, and the report is a public issue
 * that a triage session reads. So only a path that is a test file of the
 * repository gets out of here, and no other text of the log.
 * It imports nothing: build.ts loads this source as it is, with nothing built.
 */

/** The most names a report holds for one job; src/tracks/failure-report.ts takes no more. */
export const MAX_FAILED_FILES = 10;

/** The highest number a report's `and <n> more` holds, for the build that writes it and the check that reads it. */
export const MAX_MORE_FILES = 9999;

const MAX_PATH = 200;

/** The colour codes Vitest prints around its words. */
const COLOUR = /\u001b\[[0-9;]*m/g;
/** The time GitHub puts before each line of a log. */
const TIME = /^\uFEFF?[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z /;
/** ` FAIL  <path> > <test>`, or ` FAIL  <path> [ <path> ]` for a whole suite. */
const FAILED = /^\s*FAIL\s+(\S+)/;

/** Whether a path has the form of a test file of this repository, in characters that mean nothing in Markdown code. */
export function isTestFilePath(path: string): boolean {
  return (
    path.length <= MAX_PATH &&
    /^[A-Za-z0-9._/-]+$/.test(path) &&
    !path.split("/").includes("..") &&
    /^(?:test\/.+\.test\.ts|web\/src\/.+\.test\.tsx?)$/.test(path)
  );
}

/** The test files that `log` says failed, sorted, each once. `known` holds the files of the repository: a path outside it is left out. */
export function failedTestFiles(log: string, known: readonly string[]): string[] {
  const files = new Set(known.filter(isTestFilePath));
  const failed = new Set<string>();
  for (const line of log.split("\n")) {
    if (!line.includes("FAIL")) continue;
    const path = FAILED.exec(line.replace(COLOUR, "").replace(TIME, ""))?.[1];
    if (path !== undefined && files.has(path)) failed.add(path);
  }
  return [...failed].sort();
}
