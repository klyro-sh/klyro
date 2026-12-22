/**
 * Pins what the runner and the clerk print, what they ask GitHub, and the
 * merges, statuses and issues they leave, as main does before the code host
 * interface (klyro-sh/klyro#159). A change behind the interface that alters
 * an output, a request, a merge or a ticket's state fails here. The golden
 * files under test/fixtures/state-159/golden/ were captured on main;
 * requests.json was captured again when the PR read was split in two.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { SETTLE_MS } from "../src/pipeline/clerk.js";
import { parseTicketRef } from "../src/refs.js";
import { parseBrief, withBrief } from "../src/tickets/brief.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const GOLDEN = join(import.meta.dirname, "fixtures", "state-159", "golden");

const SECTIONS = ["## Goal", "", "Change `src/a.ts`.", "", "## Acceptance", "", "- a test passes", "", "## Out of scope", "", "None.", "", "## Accepted edge cases", "", "None."];
const BRIEF = withBrief("", parseBrief(SECTIONS.join("\n")));
/** A brief with a risk: line, so the clerk's merge question reads the PR's body for its ## Rollback section. */
const RISKY = withBrief("", parseBrief(["risk: medium", "", ...SECTIONS].join("\n")));

/**
 * Track Zed/App#1 with tickets #10 and #12 in review and #11 ready. #20 is
 * the owner's PR closing #10, green and approved at its head; #21 is
 * mallory's PR closing #10; #22 closes #12 with failed checks. #23 closes
 * #13, whose brief says risk: medium, and changes yarn.lock, so the clerk
 * asks the owner and reads #23's body (manager decision on the brief's
 * golden list: the clerk's body read in place of pulls/20).
 */
function github(): FakeGitHub {
  const gh = new FakeGitHub();
  gh.addIssue("Zed/App#1", { title: "App track", subIssues: ["Zed/App#10", "Zed/App#11", "Zed/App#12", "Zed/App#13"], labels: ["klyro:track"] });
  gh.addIssue("Zed/App#10", { title: "Ten", labels: ["klyro:review"], body: BRIEF });
  gh.addIssue("Zed/App#11", { title: "Eleven", labels: ["klyro:ready"], body: BRIEF });
  gh.addIssue("Zed/App#12", { title: "Twelve", labels: ["klyro:review"], body: BRIEF });
  gh.addIssue("Zed/App#13", { title: "Thirteen", labels: ["klyro:review"], body: RISKY });
  gh.addPull("Zed/App#20", { closes: ["Zed/App#10"], files: [{ filename: "src/a.ts", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" }] });
  gh.addPull("Zed/App#21", { closes: ["Zed/App#10"], author: "mallory", headRefName: "mallory/10", headRefOid: "b".repeat(40) });
  gh.addPull("Zed/App#22", { closes: ["Zed/App#12"], checks: "FAILURE", headRefOid: "c".repeat(40) });
  gh.addPull("Zed/App#23", {
    closes: ["Zed/App#13"],
    headRefOid: "d".repeat(40),
    files: [{ filename: "yarn.lock", status: "modified", patch: "@@ -1 +1 @@\n-left-pad@1.0.0\n+left-pad@1.3.0" }],
  });
  return gh;
}

describe("code host golden run", () => {
  it("prints, asks GitHub, merges and closes as main does", async () => {
    const paths = await tempPaths();
    await mkdir(paths.configDir, { recursive: true });
    await writeFile(join(paths.configDir, "config.json"), JSON.stringify({ janitor: { enabled: false } }));
    const clock = new FakeClock();
    const registry = new TrackRegistry(join(paths.configDir, "tracks.json"), clock);
    const track = parseTicketRef("Zed/App#1");
    await registry.add(track, new Date(clock.now()));
    await registry.setSwitch(track, "autoMerge", "true");
    await registry.setSwitch(track, "readyFloor", "0");
    const gh = github();
    const scrub = (text: string) => text.split(paths.stateDir).join("<state>").split(paths.configDir).join("<state>");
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
      try {
        await program.parseAsync(["node", "klyro", ...argv]);
      } catch (error) {
        return scrub(`${output}error: ${(error as Error).message}\n`);
      }
      return scrub(output);
    };

    await expect(await klyro("runner", "--json")).toMatchFileSnapshot(join(GOLDEN, "01-runner.txt"));
    await expect(await klyro("clerk", "--json")).toMatchFileSnapshot(join(GOLDEN, "02-clerk.txt"));
    clock.advance(SETTLE_MS);
    await expect(await klyro("clerk", "--json")).toMatchFileSnapshot(join(GOLDEN, "03-clerk.txt"));
    clock.advance(SETTLE_MS);
    await expect(await klyro("clerk", "--json")).toMatchFileSnapshot(join(GOLDEN, "04-clerk.txt"));

    await expect(`${scrub(JSON.stringify(gh.requests, null, 2))}\n`).toMatchFileSnapshot(join(GOLDEN, "requests.json"));
    const after = {
      merges: gh.merges,
      statuses: gh.statuses,
      issues: [...gh.issues.values()]
        .map((i) => ({ ref: `${i.owner}/${i.repo}#${i.number}`, state: i.state, labels: [...i.labels].sort() }))
        .sort((a, b) => a.ref.localeCompare(b.ref)),
      pulls: gh.pulls.map((p) => ({ ref: `${p.owner}/${p.repo}#${p.number}`, state: p.state, head: p.headRefOid })),
    };
    await expect(`${scrub(JSON.stringify(after, null, 2))}\n`).toMatchFileSnapshot(join(GOLDEN, "fake-after.json"));
  });
});
