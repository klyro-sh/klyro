/**
 * The digest's own types, apart from memory-digest.ts so that the web app's
 * shared types can name them. Like shared.ts, this file imports nothing, so the
 * browser bundle can use it.
 */

/** One repo's section of a memory digest, as `parseDigest` reads it and the route answers it. */
export interface MemoryDigestRepo {
  readonly repo: string;
  /** `the first fact`, or the last digest's time such as `2026-12-09 10:00 UTC`. */
  readonly since: string;
  readonly added: number;
  readonly retired: number;
  readonly recalls: number;
  /** The block's lines as the file holds them; none for `No facts to list.`. The route escapes them. */
  readonly lines: readonly string[];
  readonly moreAdded: number;
  readonly moreRetired: number;
}
