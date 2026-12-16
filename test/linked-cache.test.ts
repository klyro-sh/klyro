import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { chmod, mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CachedPull, getLinked, LINKED_CACHE_MS, putLinked } from "../src/github/linked-cache.js";
import { parseChangeRef, parseTicketRef } from "../src/refs.js";
import { tempDir } from "./helpers.js";

const TICKET = parseTicketRef("O/R#2");
const NOW = Date.parse("2026-12-16T12:00:00.000Z");

const PULLS: CachedPull[] = [
  { ref: parseChangeRef("o/r#10"), url: "https://github.com/o/r/pull/10", state: "open", headSha: "a".repeat(40), headRef: "klyro/2", author: "owner", baseRef: "main" },
  { ref: parseChangeRef("o/r#11"), url: "https://github.com/o/r/pull/11", state: "merged", headSha: "b".repeat(40), headRef: "other", author: "someone", baseRef: "release" },
];

/** The file the cache keeps `o/r#2` in. */
function fileFor(cacheDir: string, key = "o/r#2"): string {
  return join(cacheDir, "pulls", `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`);
}

function entry(over: Record<string, unknown> = {}, pull: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    key: "o/r#2",
    fetchedAt: new Date(NOW).toISOString(),
    pulls: [{ ref: "o/r#10", url: "https://github.com/o/r/pull/10", state: "open", headSha: "a".repeat(40), headRef: "klyro/2", author: "owner", baseRef: "main", ...pull }],
    ...over,
  });
}

async function cacheWith(text: string): Promise<string> {
  const cacheDir = await tempDir();
  await mkdir(join(cacheDir, "pulls"), { recursive: true });
  await writeFile(fileFor(cacheDir), text);
  return cacheDir;
}

describe("the linked pull request cache", () => {
  it("gives back what the clerk kept, within 2 minutes", async () => {
    const cacheDir = await tempDir();
    await putLinked(cacheDir, TICKET, PULLS, NOW);
    expect(await getLinked(cacheDir, TICKET, NOW)).toEqual(PULLS);
    expect(await getLinked(cacheDir, TICKET, NOW + LINKED_CACHE_MS)).toEqual(PULLS);
    // The ticket's key is lower-cased, so another spelling finds the same entry.
    expect(await getLinked(cacheDir, parseTicketRef("o/r#2"), NOW)).toEqual(PULLS);
  });

  it("keeps the folder and each file owner-only", async () => {
    const cacheDir = await tempDir();
    await putLinked(cacheDir, TICKET, PULLS, NOW);
    expect(statSync(join(cacheDir, "pulls")).mode & 0o777).toBe(0o700);
    const files = await readdir(join(cacheDir, "pulls"));
    expect(files).toHaveLength(1);
    expect(statSync(fileFor(cacheDir)).mode & 0o777).toBe(0o600);
  });

  it("gives nothing 2 minutes and 1 ms after the read", async () => {
    const cacheDir = await tempDir();
    await putLinked(cacheDir, TICKET, PULLS, NOW);
    expect(await getLinked(cacheDir, TICKET, NOW + LINKED_CACHE_MS + 1)).toBeUndefined();
  });

  it("gives nothing for a read dated more than 5 seconds ahead", async () => {
    const cacheDir = await tempDir();
    await putLinked(cacheDir, TICKET, PULLS, NOW + 6_000);
    expect(await getLinked(cacheDir, TICKET, NOW)).toBeUndefined();
    await putLinked(cacheDir, TICKET, PULLS, NOW + 5_000);
    expect(await getLinked(cacheDir, TICKET, NOW)).toEqual(PULLS);
  });

  it("gives nothing when the file is missing", async () => {
    expect(await getLinked(await tempDir(), TICKET, NOW)).toBeUndefined();
  });

  it("gives nothing for an entry kept for another ticket", async () => {
    expect(await getLinked(await cacheWith(entry()), TICKET, NOW)).toEqual([expect.objectContaining({ headRef: "klyro/2" })]);
    expect(await getLinked(await cacheWith(entry({ key: "o/r#3" })), TICKET, NOW)).toBeUndefined();
  });

  it("gives nothing for an extra or missing field", async () => {
    expect(await getLinked(await cacheWith(entry({}, { body: "text" })), TICKET, NOW)).toBeUndefined();
    expect(await getLinked(await cacheWith(entry({ extra: 1 })), TICKET, NOW)).toBeUndefined();
    expect(await getLinked(await cacheWith(entry({}, { baseRef: undefined })), TICKET, NOW)).toBeUndefined();
    expect(await getLinked(await cacheWith(entry({ v: 2 })), TICKET, NOW)).toBeUndefined();
    expect(await getLinked(await cacheWith(entry({}, { state: "draft" })), TICKET, NOW)).toBeUndefined();
    expect(await getLinked(await cacheWith(entry({}, { ref: "not a ref" })), TICKET, NOW)).toBeUndefined();
  });

  it("gives nothing for a file over 64 KiB", async () => {
    const big = entry({}, { url: `https://github.com/o/r/pull/10#${"x".repeat(64 * 1024)}` });
    expect(await getLinked(await cacheWith(big), TICKET, NOW)).toBeUndefined();
  });

  it("gives nothing for a symlink or a folder", async () => {
    const target = join(await tempDir(), "entry.json");
    await writeFile(target, entry());
    const cacheDir = await tempDir();
    await mkdir(join(cacheDir, "pulls"), { recursive: true });
    await symlink(target, fileFor(cacheDir));
    expect(await getLinked(cacheDir, TICKET, NOW)).toBeUndefined();

    const folder = await tempDir();
    await mkdir(fileFor(folder), { recursive: true });
    expect(await getLinked(folder, TICKET, NOW)).toBeUndefined();
  });

  it("gives nothing for a file that is not JSON", async () => {
    await expect(getLinked(await cacheWith("{not json"), TICKET, NOW)).resolves.toBeUndefined();
    await expect(getLinked(await cacheWith(""), TICKET, NOW)).resolves.toBeUndefined();
  });

  it("warns and does not throw when the folder cannot be written", async () => {
    const parent = await tempDir();
    const warnings: string[] = [];
    // A read-only parent: the cache folder cannot be made in it.
    await chmod(parent, 0o500);
    try {
      await expect(putLinked(join(parent, "cache"), TICKET, PULLS, NOW, (m) => warnings.push(m))).resolves.toBeUndefined();
    } finally {
      await chmod(parent, 0o700);
    }
    expect(warnings).toEqual([expect.stringMatching(/^klyro: could not write the linked pull request cache: /)]);
  });
});
