import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { createGitHubClient } from "../src/github/client.js";
import { SearchCache } from "../src/github/search-cache.js";
import { GitHubTracker } from "../src/github/tracker.js";
import { parseTicketRef } from "../src/refs.js";
import { parseBrief, RESULT_MARKER, withBrief } from "../src/tickets/brief.js";
import { createTrackers, trackerFor } from "../src/tracker/registry.js";
import { StatusConflictError } from "../src/tracker/tracker.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { TrackService } from "../src/tracks/service.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, tempDir } from "./helpers.js";

const SRC = join(import.meta.dirname, "..", "src");
/** The one module that may import src/github/issues.ts. */
const ALLOWED = "github/tracker.ts";

/** Every module specifier a source file imports or re-exports, statically or dynamically. */
function specifiers(source: string): string[] {
  const found: string[] = [];
  for (const pattern of [/\b(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/g, /\bimport\s*["']([^"']+)["']/g, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g]) {
    for (const match of source.matchAll(pattern)) if (match[1] !== undefined) found.push(match[1]);
  }
  return found;
}

function importsIssues(source: string): boolean {
  return specifiers(source).some((s) => s.endsWith("github/issues.js") || s === "./issues.js");
}

async function sourceFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(path)));
    else if (entry.name.endsWith(".ts")) files.push(path);
  }
  return files;
}

function client(gh: FakeGitHub) {
  return createGitHubClient({ outgoing: undefined, token: "t", fetch: gh.fetch, throttle: false, onWarn: () => {} });
}

const BRIEF = `## Goal

Make the thing.

## Acceptance

- it works

## Out of scope

None.

## Accepted edge cases

None.
`;

describe("the tracker boundary", () => {
  it("flags an import of issues.ts in any form", () => {
    expect(importsIssues(`import { fetchTrack } from "../github/issues.js";`)).toBe(true);
    expect(importsIssues(`const m = await import("./issues.js");`)).toBe(true);
    expect(importsIssues(`export { fetchTrack } from "./github/issues.js";`)).toBe(true);
    expect(importsIssues(`import type {\n  IssueText,\n} from "../github/issues.js";`)).toBe(true);
    expect(importsIssues(`import { fetchTrack } from "../tracker/tracker.js";`)).toBe(false);
  });

  it("leaves src/github/tracker.ts the only module in src that imports issues.ts", async () => {
    const offenders: string[] = [];
    let allowedSeen = false;
    for (const file of await sourceFiles(SRC)) {
      const name = relative(SRC, file).split("\\").join("/");
      const imports = importsIssues(await readFile(file, "utf8"));
      if (name === ALLOWED) allowedSeen = imports;
      else if (imports) offenders.push(name);
    }
    expect(offenders).toEqual([]);
    // The walk saw the one allowed importer, so it read src at all.
    expect(allowedSeen).toBe(true);
  });

  it("reaches a GitHub ref's tracker through the registry", () => {
    const gh = new FakeGitHub();
    expect(trackerFor(createTrackers(client(gh)), parseTicketRef("o/r#1"))).toBeInstanceOf(GitHubTracker);
  });
});

describe("guards through the tracker", () => {
  it("refuses a status move whose current status is not in from, and changes no label", async () => {
    const gh = new FakeGitHub();
    gh.addIssue("Zed/App#10", { labels: ["klyro:new"] });
    const ref = parseTicketRef("Zed/App#10");
    const tracker = trackerFor(createTrackers(client(gh)), ref);
    const before = gh.requests.length;
    const error = await tracker.setStatus(ref, "working", { from: ["ready"] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StatusConflictError);
    expect((error as Error).message).toMatch(/is new, not ready/);
    expect(gh.requests.slice(before).filter((r) => r.path.includes("/labels"))).toEqual([]);
    expect(gh.issue("Zed/App#10").labels).toEqual(["klyro:new"]);
  });

  it("does not trust a brief, or a missing one, when another login edited the body last", async () => {
    const gh = new FakeGitHub();
    gh.addIssue("Zed/App#10", { labels: ["klyro:new"], body: withBrief("", parseBrief(BRIEF)), lastEditedBy: "mallory" });
    gh.addIssue("Zed/App#11", { labels: ["klyro:new"], body: "no brief here", lastEditedBy: "mallory" });
    gh.addIssue("Zed/App#12", { labels: ["klyro:new"], body: "no brief here" });
    const clock = new FakeClock();
    const tracks = new TrackService({
      trackers: createTrackers(client(gh)),
      registry: new TrackRegistry(join(await tempDir(), "tracks.json")),
      cache: new SearchCache({ dir: await tempDir(), clock, spacingMs: 0 }),
      clock,
    });
    expect(await tracks.readBrief(parseTicketRef("Zed/App#10"))).toMatchObject({ review: "untrusted", status: "new" });
    expect(await tracks.readBrief(parseTicketRef("Zed/App#11"))).toEqual({ status: "new", editedByOther: true });
    expect(await tracks.readBrief(parseTicketRef("Zed/App#12"))).toEqual({ status: "new" });
  });

  it("reads only the owner's own result comment", async () => {
    const gh = new FakeGitHub();
    gh.addIssue("Zed/App#10", { labels: ["klyro:review"] });
    const mine = gh.addComment("Zed/App#10", `${RESULT_MARKER}\n\nmine`);
    gh.addComment("Zed/App#10", `${RESULT_MARKER}\n\ntheirs`, "mallory");
    const ref = parseTicketRef("Zed/App#10");
    expect(await trackerFor(createTrackers(client(gh)), ref).readResult(ref)).toEqual({ id: mine.id, url: mine.url, body: mine.body });
  });
});
