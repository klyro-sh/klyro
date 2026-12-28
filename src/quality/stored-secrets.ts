import { Refusal } from "../refusal.js";
import { StoredValues } from "../secret-store/forms.js";
import type { SecretStore } from "../secret-store/store.js";
import type { WorktreeGit } from "../sessions/safe-git.js";
import { EMPTY_TREE } from "./checked.js";
import { DIFF_MAX_BYTES, DIFF_MAX_MB, diffPath, firstLine, overDiffLimit, PLAIN_DIFF, ScanError } from "./diff.js";
import type { ScanFinding, ToolRun } from "./scan.js";

/**
 * The scan's own check for values of the secret store: gitleaks knows the
 * formats of common keys, not what the owner stored. It runs outside the
 * sandbox on commits a worker wrote, so it reads them only from Klyro's copy
 * and only compares. A value is in memory alone; a finding names the secret.
 */

const TOOL = "secret-store";
/** In the place of a path that holds a value. No findings file may name it. */
export const FILE_NAME = "(file name)";
const COMMIT_MESSAGE = "(commit message)";

type Cause = NonNullable<ToolRun["cause"]>;

/** The store as the scan found it: its values, or why there is nothing to look for. */
export type StoredSecrets = { readonly values: StoredValues } | { readonly values?: undefined; readonly run: ToolRun };

/** Reads every value once. With no name in the store nothing is decrypted. */
export async function openStoredSecrets(store: SecretStore): Promise<StoredSecrets> {
  const empty: StoredSecrets = { run: { tool: TOOL, status: "skipped", detail: "the secret store is empty", findings: [] } };
  try {
    if ((await store.list()).length === 0) return empty;
    const values = await store.readAll();
    return values.size === 0 ? empty : { values: new StoredValues(values) };
  } catch (error) {
    return { run: failed(error, []) };
  }
}

/** Another error's own text could hold anything, a value too. */
function failed(error: unknown, findings: ScanFinding[]): ToolRun {
  const own = error instanceof Refusal || error instanceof ScanError;
  const cause: Cause = error instanceof CommitError ? error.why : "store";
  return { tool: TOOL, status: "error", detail: own ? error.message : "the secret store could not be read", findings, cause };
}

class CommitError extends ScanError {
  constructor(
    readonly why: Exclude<Cause, "store">,
    message: string,
  ) {
    super(message);
  }
}

/** The run with no stored value in any text. */
export function cleanRun(run: ToolRun, values: StoredValues | undefined): ToolRun {
  if (values === undefined) return run;
  const findings = run.findings.map((f) => ({ ...f, rule: values.clean(f.rule), file: values.holds(f.file) ? FILE_NAME : f.file, message: values.clean(f.message) }));
  return { ...run, detail: values.clean(run.detail), findings };
}

/**
 * Looks for the values in every commit from the merge-base to the head, the
 * oldest first, so one that a later commit took out is found too. There is one
 * finding per secret and file, for its first place. A commit that cannot be
 * read makes the run an error, and the others are still read: what they hold
 * decides whether the branch may be rewritten.
 */
export async function scanForStoredSecrets(git: WorktreeGit, stored: StoredSecrets, mergeBase: string, head: string): Promise<ToolRun> {
  if (stored.values === undefined) return stored.run;
  const { values } = stored;
  const findings = new Map<string, ScanFinding>();
  let failure: CommitError | undefined;
  const reads = async (work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      // Any other error is not the store's either: that was read before. Its own text could hold anything.
      failure ??= error instanceof CommitError ? error : new CommitError("commit", "a commit could not be read");
    }
  };
  await reads(async () => {
    // Never "not on the base branch": the caller names the base, and one that holds a commit of the PR would hide it.
    const listed = await output(git, head, values, ["rev-list", "--reverse", "--topo-order", "--parents", `${mergeBase}..${head}`]);
    for (const line of listed.split("\n").filter((l) => l !== "")) {
      const [commit = "", ...parents] = line.split(" ");
      const add = (name: string, form: string, file: string, at?: number) => {
        const key = `${name}\0${file}`;
        if (findings.has(key)) return;
        const message = `a stored secret, ${form}, in commit ${commit.slice(0, 12)}`;
        findings.set(key, { tool: TOOL, rule: `stored-value:${name}`, severity: "critical", file, ...(at !== undefined ? { line: at } : {}), message });
      };
      const commitGit = (args: readonly string[]) => output(git, commit, values, args);
      await reads(async () => {
        for (const file of await addedBy(commitGit, commit, parents)) {
          const inName = values.holds(file.path);
          for (const [name, { form, line: at }] of placesIn(file.runs, values)) add(name, form, inName ? FILE_NAME : file.path, inName ? undefined : at);
        }
      });
      await reads(async () => {
        for (const path of await pathsOf(commitGit, commit, parents)) for (const [name, { form }] of values.find(path)) add(name, form, FILE_NAME);
      });
      await reads(async () => {
        // The object itself, which holds the author and the committer too: `git log` ends a message at a NUL byte and decodes it as the commit asks.
        for (const [name, { form }] of values.find(await commitGit(["cat-file", "commit", commit]))) add(name, form, COMMIT_MESSAGE);
      });
    }
  });
  const found = [...findings.values()];
  if (failure !== undefined) return failed(failure, found);
  return { tool: TOOL, status: "ran", detail: `${found.length} finding${found.length === 1 ? "" : "s"}`, findings: found };
}

type CommitGit = (args: readonly string[]) => Promise<string>;

async function output(git: WorktreeGit, commit: string, values: StoredValues, args: readonly string[]): Promise<string> {
  const result = await git(args, 60_000, DIFF_MAX_BYTES);
  const id = commit.slice(0, 12);
  if (overDiffLimit(result)) throw new CommitError("commit-size", `commit ${id} is larger than ${DIFF_MAX_MB} MB as text (images count about double), so it was not read in full`);
  // The arguments can hold a path, so they are not repeated.
  if (result.code !== 0) throw new CommitError("commit", `git could not read commit ${id}: ${firstLine(values.clean(result.stderr)) || `exit ${result.code}`}`);
  return result.stdout;
}

/** Added lines that follow each other, from the line `start`. */
interface Run {
  readonly start: number;
  readonly lines: string[];
}

interface AddedFile {
  /** The path as git wrote it, with every odd byte escaped: two paths that decode to the same text still differ. */
  readonly header: string;
  readonly path: string;
  readonly runs: Run[];
}

/** The first place of each value in a file's added lines, with its line in the file. */
function placesIn(runs: readonly Run[], values: StoredValues): Map<string, { form: string; line: number }> {
  const places = new Map<string, { form: string; line: number }>();
  // All at once first: almost no file holds a value, and a file can have very many runs.
  if (!values.holds(runs.map((run) => run.lines.join("\n")).join("\n"))) return places;
  for (const run of runs) {
    for (const [name, { form, line }] of values.find(run.lines.join("\n"))) if (!places.has(name)) places.set(name, { form, line: run.start + line });
  }
  return places;
}

const DIFF = ["-c", "core.quotePath=true", "diff-tree", "-r", "-p", ...PLAIN_DIFF, "--no-renames", "-U0"];
const NAMES = ["diff-tree", "-r", "--no-commit-id", "--name-only", "-z", "--no-renames"];

/** What a commit adds to its parent, or to nothing; for a merge, only the lines that are new against every parent. */
async function addedBy(git: CommitGit, commit: string, parents: readonly string[]): Promise<AddedFile[]> {
  if (parents.length < 2) return addedFiles(await git([...DIFF, parents[0] ?? EMPTY_TREE, commit]));
  const paths = await mergedPaths(git, commit);
  // A name that is not UTF-8 reached us changed, and git would find no such path: the whole diff is read instead.
  const parts = paths.some((path) => path.includes("\ufffd")) ? [[]] : chunks(paths);
  const files: AddedFile[] = [];
  for (const part of parts) {
    const byParent: AddedFile[][] = [];
    for (const parent of parents) byParent.push(addedFiles(await git(["--literal-pathspecs", ...DIFF, parent, commit, "--", ...part])));
    files.push(...addedInAll(byParent));
  }
  return files;
}

/** The paths of a merge that differ from every parent's. Not the combined diff: that leaves out the text of a binary file. */
async function mergedPaths(git: CommitGit, commit: string): Promise<string[]> {
  return namesIn(await git([...NAMES, "-c", commit]));
}

/** The paths a commit adds or changes, an empty file's too, which has no line in a diff. */
async function pathsOf(git: CommitGit, commit: string, parents: readonly string[]): Promise<string[]> {
  const present = namesIn(await git([...NAMES, "--diff-filter=d", parents[0] ?? EMPTY_TREE, commit]));
  if (parents.length < 2) return present;
  const own = new Set(await mergedPaths(git, commit));
  return present.filter((path) => own.has(path));
}

const namesIn = (listed: string) => listed.split("\0").filter((path) => path !== "");

/** The paths in parts that each fit on a command line. */
function chunks(paths: readonly string[]): string[][] {
  const parts: string[][] = [];
  let size = 0;
  for (const path of paths) {
    const last = parts.at(-1);
    size += Buffer.byteLength(path) + 1;
    if (last !== undefined && size <= 60_000) last.push(path);
    else {
      parts.push([path]);
      size = Buffer.byteLength(path) + 1;
    }
  }
  return parts;
}

/** The lines that stand as added in the diff to every parent, by their new line numbers. */
function addedInAll([first = [], ...others]: readonly AddedFile[][]): AddedFile[] {
  const numbers = others.map((files) => {
    const added = new Map<string, Set<number>>();
    for (const { header, runs } of files) {
      const lines = added.get(header) ?? new Set();
      for (const run of runs) for (const i of run.lines.keys()) lines.add(run.start + i);
      added.set(header, lines);
    }
    return added;
  });
  return first.map((file) => {
    const inAll = numbers.map((added) => added.get(file.header));
    const runs: Run[] = [];
    for (const run of file.runs) {
      for (const [i, text] of run.lines.entries()) {
        const line = run.start + i;
        if (!inAll.every((lines) => lines?.has(line) === true)) continue;
        const last = runs.at(-1);
        if (last !== undefined && last.start + last.lines.length === line) last.lines.push(text);
        else runs.push({ start: line, lines: [text] });
      }
    }
    return { ...file, runs };
  });
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * The lines each file of a diff adds. A hunk's own counts say where it ends, so
 * a line of a file is never taken for a header, whatever it starts with.
 */
export function addedFiles(diff: string): AddedFile[] {
  const files: AddedFile[] = [];
  let runs: Run[] | undefined;
  let run: Run | undefined;
  let [oldLeft, newLeft, line] = [0, 0, 0];
  for (const text of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const mark = text[0];
      // "\ No newline at end of file"
      if (mark === "\\") continue;
      if (mark === "+") {
        if (run === undefined) runs?.push((run = { start: line, lines: [] }));
        run?.lines.push(text.slice(1));
      } else run = undefined;
      if (mark !== "+") oldLeft -= 1;
      if (mark !== "-") {
        newLeft -= 1;
        line += 1;
      }
      continue;
    }
    const hunk = HUNK.exec(text);
    if (hunk !== null) {
      [oldLeft, newLeft, line] = [Number(hunk[1] ?? 1), Number(hunk[3] ?? 1), Number(hunk[2])];
      run = undefined;
    } else if (text.startsWith("+++ ")) {
      const path = diffPath(text.slice(4));
      runs = path === undefined ? undefined : [];
      if (path !== undefined && runs !== undefined) files.push({ header: text, path, runs });
    }
  }
  return files;
}
