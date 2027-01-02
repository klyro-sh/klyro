import { isDeepStrictEqual } from "node:util";
import { CHANGES_DIR } from "./changelog.js";
import type { After } from "./clock.js";
import { BaseMovedError, BranchExistsError, type CodeHost, type FilesChange, type OpenChangesRead } from "./codehost/codehost.js";
import { type ChangeRef, changeShortId } from "./refs.js";
import { commandsFor, type ReleaseDeps, Unavailable } from "./release-git.js";
import { BRANCH, isVersion, MAX_PACKAGE_BYTES, reading, Unread, type VersionPull, versionPullSchema, withinLimit } from "./release-steps.js";

/**
 * The pull request that sets the version of a release that is due (SPEC.md "The
 * release reminder"), which the reminder's step opens while
 * `releaseReminder.versionPullRequest` is on. Code only, and nothing of the
 * tree runs. Klyro makes one new branch and one pull request: it never writes
 * to a branch that exists, and never edits, closes or merges a pull request.
 * Everything read is untrusted: a pull request counts as Klyro's by its
 * repository, branch, base and author, never by its title or body, and no text
 * of GitHub, of a changelog entry or of an error goes on.
 */

/** How the pull requests are read and opened. */
export interface PullSource {
  /** `owner/repo`. */
  readonly repo: string;
  /** Signs in and gives the code host of the repository. */
  readonly host: () => Promise<Pick<CodeHost, "owner" | "openChanges" | "openFilesChange">>;
  readonly after: After;
}

/** What the step found or did: the part of the record, when there is one, and what its line says, in fixed words. */
export interface PullResult {
  readonly pull?: VersionPull;
  readonly said?: string;
}

const NOT_CONFIRMED = "GitHub could not be read or did not confirm the pull request for the version";
const NOT_WORKED_OUT = { failed: "the pull request for the version could not be prepared", bug: "the pull request for the version could not be prepared, by an error in Klyro" } as const;
const SAID = {
  moved: "main moved on GitHub, so the next check looks again at the pull request for the version",
  branch: "the branch for the version is on GitHub without an open pull request, so none was opened",
  files: "the version cannot be set in the files of this commit, so no pull request was opened",
} as const;

/** Finds Klyro's open pull request for a version, or opens the one that sets `version` on `commit`, the tracked branch's. It never throws. */
export async function versionPull(deps: ReleaseDeps, commit: string, version: string, source: PullSource): Promise<PullResult> {
  // Read before the limit on GitHub starts, so that slow git, which has its own, never reads as GitHub's failure.
  const files = versionFiles(deps, commit, version);
  await files.catch(() => {});
  try {
    return await withinLimit(source.after, (signal) => findOrOpen(files, commit, version, source, signal));
  } catch (error) {
    if (error instanceof Unread) return { pull: { state: "not-prepared", cause: "github" }, said: NOT_CONFIRMED };
    return { said: NOT_WORKED_OUT[error instanceof Unavailable ? "failed" : "bug"] };
  }
}

/** `prepared` has settled; when it failed, an open pull request is still found. */
async function findOrOpen(prepared: ReturnType<typeof versionFiles>, commit: string, version: string, { repo, host: signIn }: PullSource, signal: AbortSignal): Promise<PullResult> {
  /** One wait for GitHub: none starts after the limit, and a late answer leads to nothing. */
  const asked = async <T>(work: () => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    const answer = await reading(work);
    signal.throwIfAborted();
    return answer;
  };
  const host = await asked(signIn);
  const owner = await asked(() => host.owner());
  const findOpen = async () => ownPull(await asked(() => host.openChanges(repo)), owner, version);

  const open = await findOpen();
  if (open !== undefined) return { pull: open };
  const files = await prepared;
  if (files === undefined) return { pull: { state: "not-prepared", cause: "files" }, said: SAID.files };
  signal.throwIfAborted();
  let made: ChangeRef | undefined;
  try {
    made = await host.openFilesChange?.(repo, { parent: commit, branch: branchFor(version), base: BRANCH, files, ...wordsFor(version) }, signal);
  } catch (error) {
    if (error instanceof BaseMovedError) return { said: SAID.moved };
    if (!(error instanceof BranchExistsError)) throw new Unread();
    // Another machine may have opened it since the list was read.
    const since = await findOpen();
    return since !== undefined ? { pull: since } : { pull: { state: "branch" }, said: SAID.branch };
  }
  if (made === undefined) throw new Unread();
  const pull = versionPullSchema.parse({ state: "open", number: Number(changeShortId(made)), version, draft: false });
  return { pull, said: `pull request #${changeShortId(made)} for the version was opened` };
}

const PREFIX = "version-";
const branchFor = (version: string): string => `${PREFIX}${version}`;

/** Klyro's open pull request: the one for `version` before one for another, then the newest. Throws when there is none and the list is cut. */
function ownPull({ changes, truncated }: OpenChangesRead, owner: string, version: string): VersionPull | undefined {
  const own = changes.flatMap(({ ref, draft, fork, author, headRef, baseRef }) => {
    const named = headRef.startsWith(PREFIX) ? headRef.slice(PREFIX.length) : "";
    const isOwn = !fork && baseRef === BRANCH && isVersion(named) && author !== "" && author.toLowerCase() === owner.toLowerCase();
    return isOwn ? [{ state: "open" as const, number: Number(changeShortId(ref)), version: named, draft }] : [];
  });
  // The list is newest first.
  const found = own.find((pull) => pull.version === version) ?? own[0];
  if (found === undefined && truncated) throw new Unread();
  return found === undefined ? undefined : versionPullSchema.parse(found);
}

/** The commit's message with the title and the body: fixed words with the version, and no text of anyone else. */
function wordsFor(version: string): Pick<FilesChange, "message" | "title" | "body"> {
  const title = `chore(release): set version ${version}`;
  return {
    message: title,
    title,
    body: [
      "Klyro opened this pull request, since a release is due and `main` does not have its version yet. The setting `releaseReminder.versionPullRequest` turns this on.",
      `It sets version ${version} in \`package.json\` and \`package-lock.json\`, and adds the changelog entry \`${entryPath(version)}\`. Nothing else changes.`,
      "Merging it releases nothing: the owner still signs the tag and pushes it, as `docs/releasing.md` says.",
    ].join("\n\n"),
  };
}

const entryPath = (version: string): string => `${CHANGES_DIR}/${branchFor(version)}.md`;
const entryText = (version: string): string => `---\ntype: change\n---\nThe version in \`package.json\` and \`package-lock.json\` is ${version} now, for the next release.\n`;

/** The files with a version, and where in each it stands. */
const VERSIONED: ReadonlyArray<{ readonly path: string; readonly places: ReadonlyArray<readonly string[]> }> = [
  { path: "package.json", places: [["version"]] },
  { path: "package-lock.json", places: [["version"], ["packages", "", "version"]] },
];

/** The files that set `version` on `commit`, read with git; undefined when the owner has to set it by hand. Throws when git fails. */
async function versionFiles(deps: ReleaseDeps, commit: string, version: string): Promise<FilesChange["files"] | undefined> {
  const { read } = commandsFor(deps);
  const listed = await read(["ls-tree", "--full-tree", "--long", "-z", commit, "--", ...VERSIONED.map(({ path }) => path), entryPath(version)]);
  const held = new Map(listed.split("\0").map((line) => [line.slice(line.indexOf("\t") + 1), line]));
  if (held.has(entryPath(version))) return undefined;
  const files = [];
  for (const { path, places } of VERSIONED) {
    // A regular file that is not executable: GitHub would get it back as one.
    const [, blob, size] = /^100644 blob ([0-9a-f]+) +(\d+)\t/.exec(held.get(path) ?? "") ?? [];
    if (blob === undefined || Number(size) > MAX_PACKAGE_BYTES) return undefined;
    const old = await read(["cat-file", "blob", blob]);
    // Bytes that are no UTF-8 are read as U+FFFD, so the text could not be given back as it was.
    if (old.includes("\uFFFD") || Buffer.byteLength(old) !== Number(size)) return undefined;
    const text = withVersion(old, places, version, path === "package.json");
    if (text === undefined) return undefined;
    files.push({ path, text });
  }
  return [...files, { path: entryPath(version), text: entryText(version) }];
}

/**
 * `text` with `version` at each of `places` and every other byte as it was;
 * undefined unless each is one text at keys that stand once. With `ownForm`,
 * what stands there must be a version of a release: the owner may have chosen
 * any other.
 */
function withVersion(text: string, places: ReadonlyArray<readonly string[]>, version: string, ownForm: boolean): string | undefined {
  let expected: unknown;
  try {
    expected = JSON.parse(text);
  } catch {
    return undefined;
  }
  const found = places.map((place) => textAt(text, place));
  let next = text;
  // From the last to the first, so that the earlier places stay where they are.
  for (const at of [...found].sort((a, b) => (b?.start ?? 0) - (a?.start ?? 0))) {
    if (at === undefined || (ownForm && !isVersion(at.value))) return undefined;
    next = `${next.slice(0, at.start)}${JSON.stringify(version)}${next.slice(at.end)}`;
  }
  for (const place of places) {
    const holder = place.slice(0, -1).reduce((value, key) => (value as Record<string, unknown>)[key], expected) as Record<string, unknown>;
    holder[place.at(-1) ?? ""] = version;
  }
  return isDeepStrictEqual(JSON.parse(next), expected) ? next : undefined;
}

/** A string, or a character that opens or closes an object or a list. */
const TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]]/g;

/** What follows a key, and no other string. */
const COLON = /\s*:/y;

/** Where the text at the keys `place` stands in `json`, which parses; undefined when no text is there or one of the keys stands twice. */
function textAt(json: string, place: readonly string[]): { readonly start: number; readonly end: number; readonly value: string } | undefined {
  /** The key read last in each object that is open; undefined in a list. */
  const keys: Array<string | undefined> = [];
  const seen = place.map(() => 0);
  let found: ReturnType<typeof textAt>;
  for (const { 0: token, index } of json.matchAll(TOKEN)) {
    if (token === "{" || token === "[") {
      keys.push(undefined);
      continue;
    }
    if (token === "}" || token === "]") {
      keys.pop();
      continue;
    }
    const end = index + token.length;
    const value = JSON.parse(token) as string;
    COLON.lastIndex = end;
    const isKey = COLON.test(json);
    if (isKey) keys[keys.length - 1] = value;
    if (keys.length > place.length || !keys.every((key, i) => key === place[i])) continue;
    if (isKey) seen[keys.length - 1] = (seen[keys.length - 1] ?? 0) + 1;
    else if (keys.length === place.length) found = { start: index, end, value };
  }
  return seen.every((count) => count === 1) ? found : undefined;
}
