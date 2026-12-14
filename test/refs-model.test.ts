/**
 * The ticket model and the tracker layer under it, as the CLI prints them and
 * as the track cache keeps them. The golden text under
 * test/fixtures/state-194/golden/ and the cache files under its cache/ folder
 * were made on main before the model moved to TicketRef and ChangeRef
 * (klyro-sh/klyro#194): this suite proves that move keeps every printed
 * answer, cache file, hash and key the same.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { runDoctor } from "../src/doctor.js";
import { SearchCache } from "../src/github/search-cache.js";
import { trackClosures } from "../src/janitor/janitor.js";
import { briefHash, parseBrief, withBrief } from "../src/tickets/brief.js";
import { parseIssueRef } from "../src/tickets/ref.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { trackKey } from "../src/tracks/service.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const FIXTURE = join(import.meta.dirname, "fixtures", "state-194");
const ref = parseIssueRef;

function golden(name: string): string {
  return join(FIXTURE, "golden", name);
}

const BRIEF = withBrief(
  "",
  parseBrief(["## Goal", "", "Change `src/a.ts`.", "", "## Acceptance", "", "- a test passes", "", "## Out of scope", "", "None.", "", "## Accepted edge cases", "", "None."].join("\n")),
);

/**
 * Track Zed/App#1 with tickets #10 and #11; #10 is blocked by acme/Lib#5
 * (open) and Zed/App#11 (closed). Track Zed/Other#1 has a ticket blocked by
 * acme/-lib#3, a name GitHub gives that Klyro's parser refuses, and a ready
 * ticket whose brief is not reviewed, and a ticket in review with an open PR.
 */
function github(options: { closed?: boolean } = {}): FakeGitHub {
  const gh = new FakeGitHub();
  gh.addIssue("Zed/App#1", { title: "App track", subIssues: ["Zed/App#10", "Zed/App#11"], labels: ["klyro:track"], state: options.closed ? "CLOSED" : "OPEN" });
  gh.addIssue("Zed/App#10", { title: "Ten", labels: ["klyro:ready"], body: BRIEF, blockedBy: ["acme/Lib#5", "Zed/App#11"] });
  gh.addIssue("Zed/App#11", { title: "Eleven", labels: ["klyro:done"], body: BRIEF, state: "CLOSED" });
  gh.addIssue("acme/Lib#5", { title: "Lib five" });
  gh.addPull("Zed/App#20", { state: "MERGED", closes: ["Zed/App#11"] });
  gh.addIssue("Zed/Other#1", { title: "Other track", subIssues: ["Zed/Other#2", "Zed/Other#4", "Zed/Other#5"], labels: ["klyro:track"] });
  gh.addIssue("Zed/Other#2", { title: "Two", labels: ["klyro:ready"], body: BRIEF, blockedBy: ["acme/-lib#3"] });
  gh.addIssue("Zed/Other#4", { title: "Four", labels: ["klyro:ready"], body: BRIEF });
  gh.addIssue("acme/-lib#3", { title: "Odd lib" });
  gh.addIssue("Zed/Other#5", { title: "Five", labels: ["klyro:review"], body: BRIEF });
  gh.addPull("Zed/Other#30", { closes: ["Zed/Other#5"], checks: "PENDING", headRefName: "klyro/5" });
  return gh;
}

async function setup(tracks: readonly string[], gh: FakeGitHub = github()) {
  const paths = await tempPaths();
  const clock = new FakeClock();
  const registry = new TrackRegistry(join(paths.configDir, "tracks.json"), clock);
  for (const track of tracks) await registry.add(ref(track), new Date(clock.now()));
  const klyro = async (...argv: string[]) => {
    let output = "";
    const program = buildProgram({
      env: { GITHUB_TOKEN: "t" },
      paths,
      run: fakeRunner((program) => (program === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run,
      out: (text) => {
        output += text;
      },
      fail: () => {
        output += "(failed)\n";
      },
      interactive: async () => 0,
      github: { fetch: gh.fetch, throttle: false },
      clock,
    });
    program.exitOverride();
    await program.parseAsync(["node", "klyro", ...argv]);
    return output;
  };
  const searchDir = join(paths.cacheDir, "graphql", "search");
  return { paths, clock, registry, gh, klyro, searchDir };
}

/** The file the search cache keeps a key's answer in. */
function entryName(key: string): string {
  return `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`;
}

async function onlyCacheEntry(searchDir: string, fixture: string): Promise<void> {
  await mkdir(searchDir, { recursive: true });
  await writeFile(join(searchDir, entryName("track:zed/app#1")), await readFile(join(FIXTURE, "cache", fixture), "utf8"));
}

describe("printed answers", () => {
  it("prints track show and ticket show as on main", async () => {
    const { klyro } = await setup(["Zed/App#1"]);
    await expect(await klyro("track", "show", "Zed/App#1", "--json")).toMatchFileSnapshot(golden("track-show.txt"));
    await expect(await klyro("track", "show", "Zed/App#1")).toMatchFileSnapshot(golden("track-show-plain.txt"));
    await expect(await klyro("ticket", "show", "Zed/App#10", "--json")).toMatchFileSnapshot(golden("ticket-show.txt"));
    await expect(await klyro("ticket", "show", "Zed/App#10")).toMatchFileSnapshot(golden("ticket-show-plain.txt"));
  });

  it("prints every track, with an error entry for one GitHub lacks", async () => {
    const { klyro } = await setup(["Zed/App#1", "Zed/Gone#1"]);
    await expect(await klyro("track", "show", "--json")).toMatchFileSnapshot(golden("track-show-all.txt"));
  });

  it("prints the runner's peek and the clerk's dry run as on main", async () => {
    const { klyro } = await setup(["Zed/App#1", "Zed/Other#1"]);
    await expect(await klyro("runner", "--peek", "--json")).toMatchFileSnapshot(golden("runner-peek.txt"));
    await expect(await klyro("clerk", "--dry-run", "--json")).toMatchFileSnapshot(golden("clerk-dry-run.txt"));
  });

  it("carries a blocker GitHub names acme/-lib without parsing it", async () => {
    const { klyro } = await setup(["Zed/Other#1"]);
    await expect(await klyro("track", "show", "Zed/Other#1")).toMatchFileSnapshot(golden("track-show-odd.txt"));
    await expect(await klyro("runner", "--peek")).toMatchFileSnapshot(golden("runner-peek-odd.txt"));
  });
});

describe("the track cache", () => {
  it("keeps a fresh read as on main", async () => {
    const { klyro, searchDir } = await setup(["Zed/App#1"]);
    await klyro("track", "show", "Zed/App#1");
    const files = await readdir(searchDir);
    expect(files).toEqual([entryName("track:zed/app#1")]);
    await expect(await readFile(join(searchDir, files[0] ?? ""), "utf8")).toMatchFileSnapshot(join(FIXTURE, "cache", "track.json"));
  });

  it("keeps a closed track's read as on main", async () => {
    const { klyro, searchDir } = await setup(["Zed/App#1"], github({ closed: true }));
    await klyro("track", "show", "Zed/App#1");
    await expect(await readFile(join(searchDir, entryName("track:zed/app#1")), "utf8")).toMatchFileSnapshot(join(FIXTURE, "cache", "track-closed.json"));
  });

  it("serves the kept copy while GitHub is rate limited", async () => {
    const { klyro, searchDir, gh } = await setup(["Zed/App#1"]);
    await onlyCacheEntry(searchDir, "track.json");
    gh.rateLimitedUntilEpochSeconds = 4_000_000_000;
    await expect(await klyro("track", "show", "Zed/App#1", "--json")).toMatchFileSnapshot(golden("track-show-cached.txt"));
  });

  it("reads a closed track from the kept copy for the janitor", async () => {
    const { clock, registry, searchDir } = await setup(["Zed/App#1"]);
    await onlyCacheEntry(searchDir, "track-closed.json");
    const cache = new SearchCache({ dir: dirname(searchDir), clock, spacingMs: 0 });
    expect(await trackClosures(registry, cache)).toEqual(new Map([["zed/app#1", true]]));
  });

  it("reads the tickets' repos from the kept copy for the doctor", async () => {
    const { paths, searchDir } = await setup(["Zed/App#1"]);
    await onlyCacheEntry(searchDir, "track.json");
    const now = Date.UTC(2026, 11, 10, 12);
    // Every repo trackRepos names is kept as unreadable, so the check calls no GitHub and names each.
    const repos = ["zed/app", "acme/lib", "acme/-lib"];
    await writeFile(join(paths.cacheDir, "branch-protection.json"), JSON.stringify({ repos: Object.fromEntries(repos.map((r) => [r, { at: now, error: "kept" }])) }));
    const results = await runDoctor({
      env: { GITHUB_TOKEN: "t" },
      paths,
      run: fakeRunner(() => undefined).run,
      platform: "darwin",
      nodeVersion: "v26.13.1",
      github: { fetch: github().fetch, throttle: false },
      now,
    });
    expect(results.find((r) => r.name === "branch protection")?.detail).toBe("zed/app: could not read its protection (kept)");
  });
});

describe("values derived from Owner/Repo.x#12", () => {
  const ticket = ref("Owner/Repo.x#12");

  it("keeps the brief hash and the track's cache key", () => {
    expect(briefHash(parseBrief(["## Goal", "", "Do it.", "", "## Acceptance", "", "- done", "", "## Out of scope", "", "None.", "", "## Accepted edge cases", "", "None."].join("\n")), ticket)).toBe("4afb687f248e6c1be3a428dc215ec7f99029e28addfc5aa3db5aab25a8eefae5");
    expect(trackKey(ticket)).toBe("track:owner/repo.x#12");
  });
});
