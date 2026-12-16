import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { LinkedPull } from "../codehost/codehost.js";
import { ensurePrivateDir, writeFileAtomic } from "../fsutil.js";
import { formatChangeRef, formatTicketRef, parseChangeRef, type TicketRef } from "../refs.js";

/**
 * The clerk's last read of each ticket's linked pull requests, kept for a
 * short while so `klyro check report` and `klyro worker wait-review` need not
 * read the same list again seconds later. Only the clerk writes it; a reader
 * uses an entry only when it is fresh, well formed and for its own ticket,
 * and otherwise reads GitHub as before.
 */

/** How long the clerk's read stands in for a fresh one. */
export const LINKED_CACHE_MS = 2 * 60_000;
/** How far ahead of the reader's clock an entry may be dated, for clocks a little apart. */
const FUTURE_SKEW_MS = 5_000;
/** The most an entry file may hold. */
const MAX_BYTES = 64 * 1024;

/** What a reader of the cache needs of a linked pull request. */
export type CachedPull = Pick<LinkedPull, "ref" | "url" | "state" | "headSha" | "headRef" | "author" | "baseRef">;

const pullSchema = z.strictObject({
  ref: z.string().min(1),
  url: z.string(),
  state: z.enum(["open", "closed", "merged"]),
  headSha: z.string(),
  headRef: z.string(),
  author: z.string(),
  baseRef: z.string(),
});

const entrySchema = z.strictObject({
  v: z.literal(1),
  key: z.string(),
  fetchedAt: z.iso.datetime(),
  pulls: z.array(pullSchema),
});

/** The key an entry is filed under: the ticket's ref, lower-cased. */
function ticketKey(ticket: TicketRef): string {
  return formatTicketRef(ticket).toLowerCase();
}

function pullsDir(cacheDir: string): string {
  return join(cacheDir, "pulls");
}

function entryFile(cacheDir: string, ticket: TicketRef): string {
  const hash = createHash("sha256").update(ticketKey(ticket)).digest("hex").slice(0, 32);
  return join(pullsDir(cacheDir), `${hash}.json`);
}

/**
 * Keeps the clerk's read of `ticket`'s pull requests. Never throws: a cache
 * that cannot be written only costs the readers a fresh read.
 */
export async function putLinked(
  cacheDir: string,
  ticket: TicketRef,
  pulls: readonly CachedPull[],
  now: number,
  onWarn: (message: string) => void = (m) => process.stderr.write(`${m}\n`),
): Promise<void> {
  try {
    const entry: z.infer<typeof entrySchema> = {
      v: 1,
      key: ticketKey(ticket),
      fetchedAt: new Date(now).toISOString(),
      pulls: pulls.map((p) => ({
        ref: formatChangeRef(p.ref),
        url: p.url,
        state: p.state,
        headSha: p.headSha,
        headRef: p.headRef,
        author: p.author,
        baseRef: p.baseRef,
      })),
    };
    await ensurePrivateDir(pullsDir(cacheDir));
    await writeFileAtomic(entryFile(cacheDir, ticket), JSON.stringify(entry));
  } catch (error) {
    onWarn(`klyro: could not write the linked pull request cache: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * The clerk's read of `ticket`'s pull requests, when it is at most
 * LINKED_CACHE_MS old; undefined when there is none, it is stale or dated
 * ahead, it is for another ticket, or the file is not a small regular file
 * that holds exactly the expected fields. Never throws.
 */
export async function getLinked(cacheDir: string, ticket: TicketRef, now: number): Promise<CachedPull[] | undefined> {
  try {
    const text = await readSmallFile(entryFile(cacheDir, ticket));
    if (text === undefined) return undefined;
    const parsed = entrySchema.safeParse(JSON.parse(text));
    if (!parsed.success) return undefined;
    const entry = parsed.data;
    if (entry.key !== ticketKey(ticket)) return undefined;
    const at = Date.parse(entry.fetchedAt);
    if (!Number.isFinite(at) || now - at > LINKED_CACHE_MS || at - now > FUTURE_SKEW_MS) return undefined;
    return entry.pulls.map((p) => ({ ...p, ref: parseChangeRef(p.ref) }));
  } catch {
    return undefined;
  }
}

/**
 * The file's text, read through one handle that refuses a symlink
 * (O_NOFOLLOW) and never blocks on a FIFO (O_NONBLOCK); undefined unless it
 * is a regular file of at most MAX_BYTES.
 */
async function readSmallFile(file: string): Promise<string | undefined> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES) return undefined;
    // One byte past the cap, so a file that grew while it was read shows.
    const buffer = Buffer.alloc(Math.min(stat.size + 1, MAX_BYTES + 1));
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    if (read > stat.size) return undefined;
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    await handle.close();
  }
}
