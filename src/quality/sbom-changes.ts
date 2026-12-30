import { cut, withoutPaths } from "../text.js";
import { inline } from "./report.js";
import { isRead, type SbomLockfile, type SbomPackage, type SbomRecord } from "./sbom.js";
import { FILE_NAME } from "./stored-secrets.js";

/**
 * The packages a pull request adds, removes and changes, from the SBOMs of its
 * merge base and head, for the security report's block in the pull request's
 * body. Plain code: no file, no network, no model.
 */

const NAME_MAX = 100;
const VERSION_MAX = 60;
const LICENCE_MAX = 60;
const PATH_MAX = 300;
const REASON_MAX = 200;
/** How much more of a text than its limit is cleaned: cleaning a text made for it can take the square of its length. */
const CLEANED_TIMES = 4;

const MAX_PACKAGES = 30;
const MAX_LOCKFILES = 10;
/** For the whole list, with its notes. */
const MAX_LIST = 8_000;
/** For the names in one note, so that the notes leave room for packages. */
const MAX_NOTE = 1_500;

const HEADING = "Packages:";
const CUT = "- The list is cut here, since it is too long.";

/** A package's versions on one side, and every known licence of them. */
interface Side {
  readonly versions: readonly string[];
  readonly licences: readonly string[];
}
interface PackageOn extends Side {
  readonly name: string;
}
interface ChangedPackage {
  readonly name: string;
  readonly before: Side;
  readonly after: Side;
}
interface LockfileChanges {
  readonly file: string;
  readonly added: readonly PackageOn[];
  readonly removed: readonly PackageOn[];
  readonly changed: readonly ChangedPackage[];
}

/** What differs, as the records hold it: other people's text, neither cleaned nor cut. */
export interface SbomChanges {
  /** Those with a change, by path. */
  readonly lockfiles: readonly LockfileChanges[];
  /** Changed lockfiles that were not compared, and why. */
  readonly notCompared: readonly { readonly file: string; readonly problem: string }[];
  /** Compared lockfiles that the tool read in part. */
  readonly incomplete: readonly { readonly file: string; readonly reasons: readonly string[] }[];
  /** Changed lockfiles that the tool does not read. */
  readonly leftOut: readonly string[];
  /** A record has more of these than it names. */
  readonly leftOutMore: boolean;
  /** A record has a path that holds a stored secret. */
  readonly withheld: boolean;
}

const byText = (a: string, b: string) => a.localeCompare(b, "en") || (a < b ? -1 : a > b ? 1 : 0);
const byNumber = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true }) || (a < b ? -1 : a > b ? 1 : 0);

/** What differs between the records of the merge base and the head. `differing` names the files that differ between the two commits. */
export function compareSboms(before: SbomRecord, after: SbomRecord, differing: readonly string[]): SbomChanges {
  const [old, now] = [entriesOf(before), entriesOf(after)];
  const files = [...new Set(differing)].sort(byText);
  const withheld = [before, after].some((record) => record.leftOut.includes(FILE_NAME) || record.lockfiles.some((entry) => entry.file === FILE_NAME));

  const lockfiles: LockfileChanges[] = [];
  const notCompared: { file: string; problem: string }[] = [];
  const incomplete: { file: string; reasons: string[] }[] = [];
  for (const file of files.filter(isRead)) {
    const [was, is] = [old.get(file), now.get(file)];
    if (was === undefined && is === undefined) {
      // With a withheld path this can be that file, whose name nothing may show.
      if (!withheld) notCompared.push({ file, problem: "the SBOMs do not name it" });
      continue;
    }
    const failed = [is, was].find((entry) => entry !== undefined && "problem" in entry);
    if (failed !== undefined && "problem" in failed) {
      notCompared.push({ file, problem: failed.problem });
      continue;
    }
    const partial = [was, is].flatMap((entry) => (entry !== undefined && "packages" in entry && entry.incomplete !== undefined ? [entry.incomplete] : []));
    if (partial.length > 0) incomplete.push({ file, reasons: [...new Set(partial.flat())] });
    const changes = comparePackages(file, packagesOf(was), packagesOf(is));
    if (changes.added.length + changes.removed.length + changes.changed.length > 0) lockfiles.push(changes);
  }
  const leftOut = new Set([...before.leftOut, ...after.leftOut]);
  return {
    lockfiles,
    notCompared,
    incomplete,
    leftOut: files.filter((file) => leftOut.has(file)),
    leftOutMore: before.leftOutMore !== undefined || after.leftOutMore !== undefined,
    withheld,
  };
}

/** The entries by path, without the withheld ones: two of these can be different files. */
const entriesOf = (record: SbomRecord) => new Map(record.lockfiles.filter((entry) => entry.file !== FILE_NAME).map((entry) => [entry.file, entry]));

const packagesOf = (entry: SbomLockfile | undefined) => grouped(entry !== undefined && "packages" in entry ? entry.packages : []);

/** The packages by the type of their purl and their name. */
function grouped(packages: readonly SbomPackage[]): Map<string, PackageOn> {
  const groups = new Map<string, { name: string; versions: Set<string>; licences: Set<string> }>();
  for (const { name, version, purl, licence } of packages) {
    const key = `${/^pkg:([^/]*)\//.exec(purl)?.[1] ?? ""}/${name}`;
    const group = groups.get(key) ?? { name, versions: new Set(), licences: new Set() };
    groups.set(key, group);
    group.versions.add(version);
    if (licence !== undefined && licence !== "") group.licences.add(licence);
  }
  return new Map([...groups].map(([key, { name, versions, licences }]) => [key, { name, versions: [...versions].sort(byNumber), licences: [...licences].sort(byText) }]));
}

const sameTexts = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((text, i) => text === b[i]);

function comparePackages(file: string, before: ReadonlyMap<string, PackageOn>, after: ReadonlyMap<string, PackageOn>): LockfileChanges {
  const byName = (a: { readonly name: string }, b: { readonly name: string }) => byText(a.name, b.name);
  const added = [...after].flatMap(([key, is]) => (before.has(key) ? [] : [is]));
  const removed = [...before].flatMap(([key, was]) => (after.has(key) ? [] : [was]));
  // By the versions alone: a licence that changes without them is not listed.
  const changed = [...after].flatMap(([key, is]) => {
    const was = before.get(key);
    return was === undefined || sameTexts(was.versions, is.versions) ? [] : [{ name: is.name, before: was, after: is }];
  });
  return { file, added: added.sort(byName), removed: removed.sort(byName), changed: changed.sort(byName) };
}

/** One text for a code span: on one line, without a backtick, a marker or a hidden character, and never empty. */
function clean(text: string, max: number): string {
  const start = text.slice(0, max * CLEANED_TIMES);
  // Half of a surrogate pair is no character, and GitHub could refuse the body for it.
  const flat = inline(start.replaceAll("`", "").replace(/\p{Surrogate}/gu, "\ufffd"), Number.POSITIVE_INFINITY);
  return cut(start.length < text.length ? `${flat}…` : flat, max) || "?";
}

const span = (text: string) => `\`${text}\``;
const versionsText = ({ versions }: Side) => versions.map((version) => clean(version, VERSION_MAX)).join(", ");
const licencesText = ({ licences }: Side) => licences.map((licence) => clean(licence, LICENCE_MAX)).join(", ");
const inBrackets = (text: string) => (text === "" ? "" : ` (${text})`);

const packageText = (item: PackageOn) => span(`${clean(item.name, NAME_MAX)} ${versionsText(item)}${inBrackets(licencesText(item))}`);

function changedText({ name, before, after }: ChangedPackage): string {
  const both = before.licences.length > 0 && after.licences.length > 0 && !sameTexts(before.licences, after.licences);
  const licence = both ? `${licencesText(before)} → ${licencesText(after)}` : licencesText(after);
  return span(`${clean(name, NAME_MAX)} ${versionsText(before)} → ${versionsText(after)}${inBrackets(licence)}`);
}

/** The Markdown list, at most MAX_LIST characters, with every text of the records in a code span. */
export function renderSbomChanges(changes: SbomChanges): string {
  const notes = notesOf(changes);
  const after = notes === "" ? "" : `\n\n${notes}`;
  if (changes.lockfiles.length === 0) return `${HEADING} ${notes === "" ? "no package changes." : "no change found in what was compared."}${after}`;

  const more = changes.lockfiles.length - MAX_LOCKFILES;
  const moreLine = more > 0 ? `- and ${more} more lockfile${more === 1 ? "" : "s"}` : "";
  // One of the two last lines stands at the end, never both.
  let room = MAX_LIST - `${HEADING}\n\n`.length - after.length - Math.max(CUT.length, moreLine.length);
  const take = (text: string): boolean => {
    if (text.length > room) return false;
    room -= text.length;
    return true;
  };

  const lines: string[] = [];
  /** Adds a lockfile's lines; false when the room ended before its last package. */
  const add = ({ file, added, removed, changed }: LockfileChanges): boolean => {
    const path = `- ${span(clean(file, PATH_MAX))}`;
    if (!take(`${path}\n`)) return false;
    lines.push(path);
    const kinds = [
      { what: "Added", count: added.length, items: added.slice(0, MAX_PACKAGES).map(packageText) },
      { what: "Removed", count: removed.length, items: removed.slice(0, MAX_PACKAGES).map(packageText) },
      { what: "Changed", count: changed.length, items: changed.slice(0, MAX_PACKAGES).map(changedText) },
    ];
    for (const { what, count, items } of kinds) {
      if (count === 0) continue;
      const label = `  - ${what} (${count}): `;
      const rest = count > items.length ? ` and ${count - items.length} more` : "";
      if (!take(`${label}${rest}\n`)) return false;
      const end = items.findIndex((item) => !take(`${item}, `));
      const fitting = end === -1 ? items : items.slice(0, end);
      if (fitting.length > 0) lines.push(`${label}${fitting.join(", ")}${end === -1 ? rest : ""}`);
      if (end !== -1) return false;
    }
    return true;
  };
  const whole = changes.lockfiles.slice(0, MAX_LOCKFILES).every(add);
  const last = whole ? moreLine : CUT;
  return `${HEADING}\n\n${[...lines, ...(last === "" ? [] : [last])].join("\n")}${after}`;
}

/** What the list does not cover, on one line; empty when it covers everything. */
function notesOf({ notCompared, incomplete, leftOut, leftOutMore, withheld }: SbomChanges): string {
  // A reason is the tool's own text, and can name a folder of this machine.
  const withReason = (file: string, reason: string) => `${span(clean(file, PATH_MAX))}${reason === "" ? "" : ` (${span(clean(withoutPaths(reason), REASON_MAX))})`}`;
  return [
    ...(notCompared.length > 0 ? [`Not compared: ${named(notCompared.map(({ file, problem }) => withReason(file, problem)))}.`] : []),
    ...(withheld ? ["A lockfile whose path is withheld is not compared."] : []),
    ...(leftOut.length > 0 ? [`Also changed, but cve-lite does not read them: ${named(leftOut.map((file) => withReason(file, "")))}.`] : []),
    ...(leftOutMore ? ["There are more files that cve-lite does not read."] : []),
    ...(incomplete.length > 0 ? [`The list may be incomplete, since cve-lite read only a part: ${named(incomplete.map(({ file, reasons }) => withReason(file, reasons.join("; "))))}.`] : []),
  ].join(" ");
}

/** The first of the items, as many as a note has room for, and the number of the rest. */
function named(items: readonly string[]): string {
  let length = 0;
  const fitting = items.slice(0, MAX_LOCKFILES).filter((item) => (length += item.length + 2) <= MAX_NOTE);
  const rest = items.length - fitting.length;
  return `${fitting.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}
