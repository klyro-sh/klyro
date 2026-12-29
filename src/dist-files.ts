/**
 * What of dist/ belongs to a build, and the one walk over it. `distManifest`
 * in build.ts writes a release's manifest from it, and the `build` check of
 * `klyro verify` (verify.ts) compares an install with that manifest.
 *
 * It imports nothing of src/, so build.ts can load this file directly with
 * Node's type stripping.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";

/** What other targets write directly under dist/, which is no part of an install. */
const NOT_OF_THE_BUILD: ReadonlySet<string> = new Set(["release", "webshots", "cbom.cdx.json"]);

export interface DistEntry {
  /** Relative to dist/, with `/` between its parts, and as the file system has it: a name can hold any character. */
  readonly path: string;
  readonly kind: "file" | "folder" | "symlink" | "other";
}

/**
 * Every entry under `dist` but those above, a folder before what is in it. It
 * follows no link, opens no file and refuses nothing: what an entry's name or
 * kind means is the caller's to say.
 */
export async function* distEntries(dist: string, folder = ""): AsyncGenerator<DistEntry> {
  for (const entry of await readdir(join(dist, folder), { withFileTypes: true })) {
    const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
    if (NOT_OF_THE_BUILD.has(path)) continue;
    const kind = entry.isDirectory() ? "folder" : entry.isFile() ? "file" : entry.isSymbolicLink() ? "symlink" : "other";
    yield { path, kind };
    if (kind === "folder") yield* distEntries(dist, path);
  }
}
