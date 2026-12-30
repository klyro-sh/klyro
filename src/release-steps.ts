import { z } from "zod";
import { CHANGE_TYPES, type RawChange } from "./changelog.js";
import { isHigherRelease, type LastRelease, versionOf } from "./release.js";
import { type Commands, commandsFor, type ReleaseDeps } from "./release-git.js";
import { shown } from "./shown.js";
import type { NeedRelease } from "./web/shared.js";

/**
 * What the release that is due would bring, and which version to use (SPEC.md
 * "The release reminder"), for the record and the Inbox item of
 * release-reminder.ts. Everything read is untrusted: a version and a tag must
 * have their exact form, and the text of an entry is escaped and cut before it
 * is recorded.
 */

/** The most entries the record holds; the others are counted. */
const MAX_LISTED = 20;
const MAX_VERSION = 64;
/** A larger package.json counts as one without a version, and its content is not read. */
const MAX_PACKAGE_BYTES = 1024 * 1024;
const FIRST_VERSION = "0.1.0";
/** Stands in place of the text of an entry that cannot be read. */
const UNREADABLE = "This changelog entry cannot be read.";

/** Whom a change is credited to: its pull request, or a direct push's short commit id. */
export const CREDIT = /^(?:#[1-9]\d{0,15}|[0-9a-f]{7})$/;

const isVersion = (text: string): boolean => versionOf(`v${text}`) !== undefined;
const version = z.string().max(MAX_VERSION).refine(isVersion);
const releaseTag = z
  .string()
  .max(MAX_VERSION + 1)
  .refine((tag) => versionOf(tag) !== undefined);

/** The details as `release-reminder.json` holds them. */
export const releaseDetailsSchema = z.strictObject({
  version,
  /** The tracked branch's package.json has that version already. */
  onMain: z.boolean(),
  /** The highest release tag of the clone, when the remote has no tag of that name. */
  notOnRemote: releaseTag.optional(),
  /** Security fixes first, then newest first. */
  entries: z
    .array(
      z.strictObject({
        type: z.enum(CHANGE_TYPES),
        security: z.boolean(),
        by: z.string().regex(CREDIT),
        // Holds the limit too: `shown` changes a text that is longer or not escaped.
        text: z.string().refine((text) => shown(text) === text),
      }),
    )
    .max(MAX_LISTED),
  /** How many entries are not among them. */
  more: z.number().int().min(0),
});
export type ReleaseDetails = z.infer<typeof releaseDetailsSchema>;

/** A changelog entry that a commit of the range added. */
export interface AddedEntry {
  readonly path: string;
  /** Its commit, as `CREDIT` says. */
  readonly by: string;
  /** Absent for an entry that is too large or that `readEntry` refuses. */
  readonly change?: RawChange;
}

/** The details, from the entries added since the last release, newest first. Throws when git fails or a limit does not hold. */
export async function releaseDetails(deps: ReleaseDeps, { upstream, highest }: LastRelease, added: readonly AddedEntry[]): Promise<ReleaseDetails> {
  if (highest !== undefined) releaseTag.parse(highest.tag);
  const entries = oncePerPath(added);
  const listed = [...entries.filter((entry) => entry.security), ...entries.filter((entry) => !entry.security)].slice(0, MAX_LISTED);
  const chosen = await versionOnBranch(commandsFor(deps), upstream);
  const onMain = chosen !== undefined && isVersion(chosen) && (highest === undefined || isHigherRelease(`v${chosen}`, highest.tag));
  return releaseDetailsSchema.parse({
    version: onMain ? chosen : nextVersion(highest?.tag, entries),
    onMain,
    ...(highest !== undefined && !highest.onRemote ? { notOnRemote: highest.tag } : {}),
    entries: listed.map(({ by, security, change }) => ({ type: typeOf(change), security, by, text: change === undefined ? UNREADABLE : shown(oneLine(change.body)) })),
    more: entries.length - listed.length,
  });
}

interface Entry extends AddedEntry {
  /** One of the adds of its path had the marker. */
  readonly security: boolean;
}

/** Each path once, as its newest commit added it. */
function oncePerPath(added: readonly AddedEntry[]): Entry[] {
  const byPath = new Map<string, Entry>();
  for (const entry of added) {
    const newer = byPath.get(entry.path);
    byPath.set(entry.path, { ...(newer ?? entry), security: newer?.security === true || entry.change?.security === true });
  }
  return [...byPath.values()];
}

const typeOf = (change: RawChange | undefined): RawChange["type"] => change?.type ?? "change";

/** An entry's text on one line, as `parseChange` gives it, but in time linear in its length. */
function oneLine(body: string): string {
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(" ");
}

/** The number after the highest taken one. Never a higher major number: that is the owner's choice, in package.json. */
function nextVersion(highest: string | undefined, entries: readonly Entry[]): string {
  if (highest === undefined) return FIRST_VERSION;
  const [major = 0n, minor = 0n, patch = 0n] = versionOf(highest) ?? [];
  return entries.some(({ change }) => typeOf(change) !== "fix") ? `${major}.${minor + 1n}.0` : `${major}.${minor}.${patch + 1n}`;
}

const packageVersion = z.object({ version: z.string() });

/** The version text in the commit's package.json; undefined when that file is missing, no regular file, too large, no JSON or without one. */
async function versionOnBranch({ read }: Commands, commit: string): Promise<string | undefined> {
  const listed = await read(["ls-tree", "--full-tree", "--long", "-z", commit, "--", "package.json"]);
  const [, blob, size] = /^100\d{3} blob ([0-9a-f]+) +(\d+)\t/.exec(listed) ?? [];
  if (blob === undefined || Number(size) > MAX_PACKAGE_BYTES) return undefined;
  const text = await read(["cat-file", "blob", blob]);
  try {
    return packageVersion.safeParse(JSON.parse(text)).data?.version;
  } catch {
    return undefined;
  }
}

/** The details as the Inbox item gives them. `sinceRelease`: there is a valid last release. */
export function releaseNeedDetails({ version, onMain, notOnRemote, entries, more }: ReleaseDetails, sinceRelease: boolean): NeedRelease {
  return {
    version,
    sentences: [
      onMain ? `package.json on main has version ${version} already.` : `First set version ${version} in package.json on main, by a pull request.`,
      ...(notOnRemote !== undefined ? [`The tag ${notOnRemote} is in Klyro's clone and not on GitHub, and its number counts as used.`] : []),
    ],
    sinceRelease,
    entries,
    more,
  };
}
