import type { Runner } from "./exec.js";
import { CHANGE_TYPES, type ChangeEntry, type ChangeType } from "./web/shared.js";

export { CHANGE_TYPES, type ChangeType };

/** Where each PR leaves its changelog entry: one new file per PR, so two PRs never conflict over it. */
export const CHANGES_DIR = "changes";

/** The most an entry may say: it is a line or two for the owner, not release notes. */
export const MAX_CHANGE_TEXT = 600;

export interface ParsedChange {
  readonly type: ChangeType;
  readonly text: string;
  /** The pull request fixes a security problem that users should get without waiting for the next planned release. */
  readonly security?: true;
}

export type Change = ChangeEntry;

export class ChangeEntryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChangeEntryError";
  }
}

/** An entry with its text as it is written, line breaks included. */
export interface RawChange extends Omit<ParsedChange, "text"> {
  readonly body: string;
}

/**
 * Reads an entry, for every reader of one, the website included:
 *
 * ```
 * ---
 * type: fix
 * ---
 * What changed, for the owner, in a sentence or two.
 * ```
 *
 * The header may also hold `security: true`.
 */
export function readEntry(source: string): RawChange {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(source);
  if (match === null) throw new ChangeEntryError("an entry starts with a `---` block holding `type:`, then the text");
  const fields = new Map<string, string>();
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    if (line.trim() === "") continue;
    // Trimmed in code: a pattern that also skips the spaces takes cubic time on a crafted line, and entries come from any tracked repo.
    const field = /^([a-z]+):(.*)$/s.exec(line);
    if (field === null) throw new ChangeEntryError(`cannot read the line "${line}"; write "type: ${CHANGE_TYPES.join(" | ")}"`);
    fields.set(field[1] ?? "", (field[2] ?? "").trim());
  }
  const unknown = [...fields.keys()].filter((key) => key !== "type" && key !== "security");
  if (unknown.length > 0) throw new ChangeEntryError(`unknown field ${unknown.join(", ")}; only "type" and "security" are read`);
  const security = fields.get("security");
  if (security !== undefined && security !== "true") throw new ChangeEntryError('security takes only "true"; leave the field out of an entry that is no security fix');
  const type = fields.get("type");
  if (!CHANGE_TYPES.includes(type as ChangeType)) throw new ChangeEntryError(`type must be one of ${CHANGE_TYPES.join(", ")}`);
  const body = (match[2] ?? "").trim();
  if (body === "") throw new ChangeEntryError("the entry says nothing; write a sentence or two for the owner");
  return { type: type as ChangeType, body, ...(security !== undefined ? { security: true } : {}) };
}

/** Reads an entry with its text on one line, and refuses one that is too long. */
export function parseChange(source: string): ParsedChange {
  const { body, ...header } = readEntry(source);
  const text = body.replace(/\s*\n\s*/g, " ");
  if (text.length > MAX_CHANGE_TEXT) throw new ChangeEntryError(`keep the entry under ${MAX_CHANGE_TEXT} characters; it is a line or two, not release notes`);
  return { ...header, text };
}

/** Whether a path in the repo is a changelog entry: any Markdown file in changes/ except its README. */
export function isEntryFile(file: string): boolean {
  return file.startsWith(`${CHANGES_DIR}/`) && file.endsWith(".md") && file !== `${CHANGES_DIR}/README.md` && !file.slice(CHANGES_DIR.length + 1).includes("/");
}

/** Reads the PR number from a merge commit (`Merge pull request #12 from …`) or a squash commit (`… (#12)`). */
export function prNumber(subject: string): number | undefined {
  const match = /^Merge pull request #(\d+)\b/.exec(subject) ?? /\(#(\d+)\)\s*$/.exec(subject);
  return match === null ? undefined : Number(match[1]);
}

export interface ChangeLogOptions {
  readonly root: string;
  readonly run: Runner;
  /** A git revision range, e.g. `HEAD..@{u}` for what an update brings, or `HEAD` for what is installed. */
  readonly range: string;
  /** At most this many entries, newest first. */
  readonly limit?: number;
}

const RECORD = "\x1e";
const FIELD = "\x1f";

/**
 * The entries brought in by the commits in `range`, newest first. Only the
 * branch's own history is walked (first parent), with each merge compared to
 * the branch before it, so a PR's entry is credited to the PR's merge commit.
 * An entry that cannot be read is listed with its error as its text rather
 * than dropped, so the page never hides a change.
 */
export async function readChanges(options: ChangeLogOptions): Promise<Change[]> {
  const git = (args: readonly string[]) => options.run("git", ["-C", options.root, ...args], { timeoutMs: 30_000 });
  const log = await git([
    "log",
    "--first-parent",
    "-m",
    "--diff-filter=A",
    "--name-only",
    `--format=${RECORD}%H${FIELD}%cI${FIELD}%s`,
    options.range,
    "--",
    `${CHANGES_DIR}/`,
  ]);
  if (log.code !== 0) throw new Error(`git log ${options.range} failed: ${log.stderr.trim()}`);
  const found: Array<Omit<Change, "type" | "text">> = [];
  for (const record of log.stdout.split(RECORD)) {
    const [head = "", ...files] = record.split("\n");
    const [commit = "", date = "", subject = ""] = head.split(FIELD);
    if (commit === "") continue;
    const pr = prNumber(subject);
    for (const file of files) {
      if (!isEntryFile(file)) continue;
      found.push({ file, commit, date, ...(pr !== undefined ? { pr } : {}) });
    }
  }
  const shown = options.limit === undefined ? found : found.slice(0, options.limit);
  return Promise.all(
    shown.map(async (entry): Promise<Change> => {
      const source = await git(["show", `${entry.commit}:${entry.file}`]);
      if (source.code !== 0) return { ...entry, type: "change", text: `(could not read ${entry.file}: ${source.stderr.trim()})` };
      try {
        return { ...entry, ...parseChange(source.stdout) };
      } catch (error) {
        return { ...entry, type: "change", text: `(${entry.file} cannot be read: ${(error as Error).message})` };
      }
    }),
  );
}
