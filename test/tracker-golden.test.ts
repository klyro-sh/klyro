import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempDir, tempPaths } from "./helpers.js";

/**
 * Pins what the CLI prints and what it asks GitHub, for every tracker read and
 * write, as main does before the tracker interface (#158). A change behind the
 * interface that alters an output, an error message, a request or the issues
 * it leaves fails here. The golden files were captured on main.
 */

const GOLDEN = "fixtures/state-158/golden";

const BRIEF = `## Goal

Make the thing.

## Acceptance

- \`x --y\` prints Z

## Security

- Inputs: the \`--y\` flag, typed by the owner.
- Trust boundaries: none; the CLI runs as the owner.
- Secrets: the GitHub token, which must never be printed.
- Authorization: only the owner runs the CLI.
- Data at risk: none; nothing is written.
- Threats: a token leaking into the output.

## Out of scope

None.

## Accepted edge cases

None.
`;

function world(): FakeGitHub {
  const gh = new FakeGitHub();
  gh.addIssue("Zed/App#1", { title: "The track", subIssues: ["Zed/App#10", "Zed/App#11"] });
  gh.addIssue("Zed/App#10", { title: "New one", body: "As a user I want X.", labels: ["klyro:new"] });
  gh.addIssue("Zed/App#11", { title: "Done one", state: "CLOSED", labels: ["klyro:done"] });
  return gh;
}

describe("tracker golden run", () => {
  it("prints, asks GitHub and leaves the issues as main does", async () => {
    const gh = world();
    const paths = await tempPaths();
    const dir = await tempDir();
    const clock = new FakeClock();
    const roots = [dir, paths.stateDir, paths.configDir];
    const scrub = (text: string) => {
      let out = text.replace(/N-[0-9a-f]{6}/g, "<id>");
      for (const root of roots) out = out.split(root).join("<state>");
      return out;
    };

    const klyro = async (env: Record<string, string>, ...argv: string[]) => {
      let output = "";
      const program = buildProgram({
        env: { GITHUB_TOKEN: "t", ...env },
        paths,
        run: fakeRunner(() => undefined).run,
        out: (text) => {
          output += text;
        },
        fail: () => {
          output += "[failed]\n";
        },
        interactive: async () => 0,
        github: { fetch: gh.fetch, throttle: false },
        clock,
        cwd: dir,
      });
      program.exitOverride();
      try {
        await program.parseAsync(["node", "klyro", ...argv]);
      } catch (error) {
        return `${output}error: ${(error as Error).message}\n`;
      }
      return output;
    };
    const owner = (...argv: string[]) => klyro({}, ...argv);
    const step = async (name: string, text: Promise<string>) => {
      await expect(scrub(await text)).toMatchFileSnapshot(`${GOLDEN}/${name}.txt`);
    };

    const body = join(dir, "body.md");
    await writeFile(body, "evidence\n");
    const brief = join(dir, "brief.md");
    await writeFile(brief, BRIEF);

    await step("01-track-add", owner("track", "add", "Zed/App#1"));
    await step("02-track-show", owner("track", "show", "Zed/App#1", "--json"));
    await step("03-ticket-show", owner("ticket", "show", "Zed/App#10", "--json"));
    await step("04-ticket-add", owner("ticket", "add", "Zed/App#1", "--title", "Third", "--body-file", body));
    await step("05-brief-write", owner("brief", "write", "Zed/App#10", "--file", brief));
    const hash = (await owner("brief", "hash", "Zed/App#10", "--file", brief)).trim();
    const record = join(dir, "review.json");
    await writeFile(
      record,
      JSON.stringify({
        briefSha256: hash,
        premise: [{ claim: "`x` has a --y flag", verdict: "TRUE", evidence: "src/x.ts:12 registers --y" }],
        findings: [],
      }),
    );
    await step("06-brief-write-ready", owner("brief", "write", "Zed/App#10", "--file", brief, "--note", "again", "--reviewed", record, "--ready"));
    await step("07-brief-show", owner("brief", "show", "Zed/App#10", "--json"));
    await step("08-ticket-held", owner("ticket", "status", "Zed/App#10", "held"));
    await step("09-ticket-closed", owner("ticket", "status", "Zed/App#11", "working"));
    await step("10-ticket-missing", owner("ticket", "show", "Zed/App#99"));
    const added = await klyro({ KLYRO_SESSION: "w1" }, "finding", "add", "zed/app", "--priority", "low", "--where", "src/a.ts:12", "the comment about retries is stale");
    const id = /N-[0-9a-f]{6}/.exec(added)?.[0] ?? "none";
    await step("11a-finding-add", Promise.resolve(added));
    await step("11b-finding-promote", klyro({ KLYRO_SESSION: "m1", KLYRO_ROLE: "manager" }, "finding", "promote", id, "--track", "Zed/App#1"));
    await step("12-track-remove", owner("track", "remove", "Zed/App#1"));

    await expect(`${scrub(JSON.stringify(gh.requests, null, 2))}\n`).toMatchFileSnapshot(`${GOLDEN}/requests.json`);
    const after = {
      // The fake's own record of each body is no part of what the commands leave on an issue.
      issues: [...gh.issues.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, { edits: _, ...issue }]) => [key, issue]),
      repoLabels: [...gh.repoLabels.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([repo, labels]) => [repo, [...labels].sort()]),
    };
    await expect(`${scrub(JSON.stringify(after, null, 2))}\n`).toMatchFileSnapshot(`${GOLDEN}/fake-after.json`);
  });
});
