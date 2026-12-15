/**
 * Label names as the CLI prints them, the clerk writes them and GitHub gets
 * them. The golden text under test/fixtures/state-274/golden/ was made on main
 * before the GitHub label names moved into src/github/labels.ts behind the
 * tracker's marks (klyro-sh/klyro#274): this suite proves that move keeps CLI
 * help, `klyro track show`, `klyro clerk`, the decisions and events the clerk
 * writes, every GitHub request and the labels it leaves the same.
 *
 * Placeholders: `<state>` is the temporary state folder. No other value
 * differs between two runs on main.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "commander";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { SETTLE_MS } from "../src/pipeline/clerk.js";
import { parseTicketRef } from "../src/refs.js";
import { parseBrief, RESULT_MARKER, withBrief } from "../src/tickets/brief.js";
import { TrackRegistry } from "../src/tracks/registry.js";
import { FakeGitHub } from "./fake-github.js";
import { FakeClock, fakeRunner, tempPaths } from "./helpers.js";

const FIXTURE = join(import.meta.dirname, "fixtures", "state-274");

function golden(name: string): string {
  return join(FIXTURE, "golden", name);
}

const SECTIONS = ["## Goal", "", "Change `src/a.ts`.", "", "## Acceptance", "", "- a test passes", "", "## Out of scope", "", "None.", "", "## Accepted edge cases", "", "None."];
const BRIEF = withBrief("", parseBrief(SECTIONS.join("\n")));
const SHIPS_NONE = withBrief("", parseBrief(["ships: none", "", ...SECTIONS].join("\n")));

/** The labels every ticket starts with, by number. */
const START: Record<number, string[]> = {
  10: ["klyro:done"],
  11: ["Klyro:Review"],
  12: [],
  13: ["klyro:ready"],
  14: ["klyro:working"],
  15: ["klyro:review", "klyro:ask-before-merge"],
  16: ["klyro:review"],
  17: ["klyro:held"],
  18: ["klyro:working"],
};
const CLOSED = new Set([10, 11, 12, 13, 17, 18]);

function github(): FakeGitHub {
  const gh = new FakeGitHub();
  for (const name of ["new", "ready", "working", "review", "held", "done", "track", "ask-before-merge"]) {
    gh.repoLabels.set("Zed/App", (gh.repoLabels.get("Zed/App") ?? new Set()).add(`klyro:${name}`));
  }
  const tickets = Object.keys(START).map(Number);
  gh.addIssue("Zed/App#1", { title: "App track", subIssues: tickets.map((n) => `Zed/App#${n}`), labels: ["klyro:track"] });
  for (const n of tickets) {
    gh.addIssue(`Zed/App#${n}`, {
      title: `Ticket ${n}`,
      labels: [...(START[n] ?? [])],
      body: n === 16 ? SHIPS_NONE : BRIEF,
      state: CLOSED.has(n) ? "CLOSED" : "OPEN",
    });
  }
  gh.addPull("Zed/App#20", { state: "MERGED", closes: ["Zed/App#11"] });
  // Checks still running, so it stays in review: with the defaults it would merge and #14 end done.
  gh.addPull("Zed/App#21", { closes: ["Zed/App#14"], checks: "PENDING" });
  gh.addPull("Zed/App#22", { closes: ["Zed/App#15"] });
  gh.addComment("Zed/App#16", `${RESULT_MARKER}\nThe cause was a config row; fixed it by hand.`);
  gh.addPull("Zed/App#23", { state: "MERGED", closes: ["Zed/App#17"] });
  gh.addPull("Zed/App#24", { state: "MERGED", closes: ["Zed/App#18"] });
  gh.addIssue("Zed/App#2", { title: "Empty track" });
  return gh;
}

async function setup() {
  const paths = await tempPaths();
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(join(paths.configDir, "config.json"), JSON.stringify({ janitor: { enabled: false } }));
  const clock = new FakeClock();
  const registry = new TrackRegistry(join(paths.configDir, "tracks.json"), clock);
  await registry.add(parseTicketRef("Zed/App#1"), new Date(clock.now()));
  await registry.setSwitch(parseTicketRef("Zed/App#1"), "autoMerge", "true");
  await registry.setSwitch(parseTicketRef("Zed/App#1"), "readyFloor", "0");
  await registry.add(parseTicketRef("Zed/App#2"), new Date(clock.now()));
  const gh = github();
  const program = (out: (text: string) => void) =>
    buildProgram({
      env: { GITHUB_TOKEN: "t" },
      paths,
      run: fakeRunner((name) => (name === "tmux" ? { code: 1, stderr: "no server running" } : undefined)).run,
      out,
      fail: () => out("(failed)\n"),
      interactive: async () => 0,
      github: { fetch: gh.fetch, throttle: false },
      clock,
    });
  const klyro = async (...argv: string[]) => {
    let output = "";
    const p = program((text) => {
      output += text;
    });
    p.exitOverride();
    await p.parseAsync(["node", "klyro", ...argv]);
    return output.replaceAll(paths.stateDir, "<state>").replaceAll(paths.configDir, "<state>");
  };
  return { paths, clock, gh, klyro, program };
}

function sub(command: Command, ...names: string[]): Command {
  let at = command;
  for (const name of names) {
    const next = at.commands.find((c) => c.name() === name);
    if (next === undefined) throw new Error(`no command ${names.join(" ")}`);
    at = next;
  }
  return at;
}

interface Action {
  readonly ticket?: string;
  readonly [key: string]: unknown;
}

/** Every action a `clerk --json` run printed, as one string per action. */
function actionsOf(output: string): string[] {
  const parsed = JSON.parse(output) as unknown;
  const actions: unknown[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        if (key === "actions" && Array.isArray(inner)) actions.push(...inner);
        else walk(inner);
      }
    }
  };
  walk(parsed);
  return actions.map((a) => JSON.stringify(a as Action));
}

const names = (refs: number[]) => refs.map((n) => new RegExp(`Zed/App#${n}(?!\\d)`));

describe("label names across the CLI, the clerk and GitHub, against the state-274 goldens", () => {
  it("print, write and request as on main", async () => {
    const { clock, gh, klyro, program } = await setup();

    // Step 1: help.
    const root = program(() => {});
    const help = [["track"], ["track", "add"], ["track", "remove"], ["finding"], ["finding", "promote"]].map((path) => sub(root, ...path).helpInformation()).join("\n");
    await expect(help).toMatchFileSnapshot(golden("help.txt"));

    // Steps 2-3: track show.
    const plain = await klyro("track", "show", "Zed/App#2");
    expect(plain).toContain("not labelled klyro:track");
    await expect(plain).toMatchFileSnapshot(golden("track-show-2.txt"));
    await expect(await klyro("track", "show", "Zed/App#1", "--json")).toMatchFileSnapshot(golden("track-show-1.json"));

    // Steps 4-6: the clerk.
    const dry = await klyro("clerk", "--dry-run", "--json");
    await expect(dry).toMatchFileSnapshot(golden("clerk-dry-run.json"));
    const first = await klyro("clerk", "--json");
    await expect(first).toMatchFileSnapshot(golden("clerk-1.json"));
    clock.advance(SETTLE_MS);
    const second = await klyro("clerk", "--json");
    await expect(second).toMatchFileSnapshot(golden("clerk-2.json"));
    const third = await klyro("clerk", "--json");
    await expect(third).toMatchFileSnapshot(golden("clerk-3.json"));

    // Step 7: decisions.
    const list = await klyro("decision", "list", "--all");
    await expect(list).toMatchFileSnapshot(golden("decision-list.txt"));
    const ids = [...list.matchAll(/^\s*(\S+)\s/gm)].map((m) => m[1] ?? "").filter((id) => /^[a-z]+-[\w-]+$/.test(id));
    expect(ids.length).toBeGreaterThan(0);
    const decisions: Array<Record<string, unknown>> = [];
    let shown = "";
    for (const id of ids) {
      const text = await klyro("decision", "show", id, "--json");
      shown += text;
      decisions.push(JSON.parse(text) as Record<string, unknown>);
    }
    await expect(shown).toMatchFileSnapshot(golden("decision-show.json"));

    // Step 8: events.
    await expect(await klyro("events", "show", "Zed/App#1", "--json")).toMatchFileSnapshot(golden("events.json"));

    // The fake's state.
    await expect(JSON.stringify(gh.requests, null, 2)).toMatchFileSnapshot(golden("requests.json"));
    const issues = [...gh.issues.values()]
      .map((issue) => ({ ref: `${issue.owner}/${issue.repo}#${issue.number}`, state: issue.state, labels: [...issue.labels].sort() }))
      .sort((a, b) => a.ref.localeCompare(b.ref));
    const labelsOf = (n: number) => issues.find((i) => i.ref === `Zed/App#${n}`)?.labels;
    await expect(JSON.stringify({ merges: gh.merges, issues }, null, 2)).toMatchFileSnapshot(golden("fake-after.json"));

    // (a) the ask-before-merge hold.
    const posted = decisions.map((d) => JSON.stringify(d));
    const hold = posted.find((d) => d.includes("Zed/App#15 is labelled klyro:ask-before-merge"));
    expect(hold).toBeDefined();
    expect(hold).toContain(JSON.stringify("You look at the change yourself first, then set the ticket back to klyro:review to be asked again."));
    expect(gh.requests.some((r) => r.method === "PUT" && r.path === "/repos/Zed/App/pulls/22/merge")).toBe(false);
    expect(labelsOf(15)).toContain("klyro:held");

    // (b) the ships: none question.
    const accept = posted.find((d) => d.includes("Zed/App#16") && d.includes("accept-"));
    expect(accept).toBeDefined();
    expect(accept).toContain(JSON.stringify("You read the result yourself first, then set the ticket back to klyro:review to be asked again."));

    // (c) a closed ticket still marked active.
    expect(labelsOf(11)).toContain("klyro:done");
    expect(actionsOf(dry).some((a) => names([11])[0]?.test(a))).toBe(true);

    // (d) closed tickets left alone.
    for (const output of [dry, first, second, third]) {
      for (const pattern of names([10, 12, 13])) expect(actionsOf(output).filter((a) => pattern.test(a))).toEqual([]);
    }
    const touched = gh.requests.filter((r) => r.method !== "GET" && r.path !== "/graphql" && /\/issues\/(10|12|13)(\/|$)/.test(r.path));
    expect(touched).toEqual([]);
    for (const n of [10, 12, 13]) expect(labelsOf(n)).toEqual([...(START[n] ?? [])].sort());

    // (e) working with an open PR moves to review.
    expect(labelsOf(14)).toContain("klyro:review");

    // (f) closed held and working tickets end done.
    expect(labelsOf(17)).toContain("klyro:done");
    expect(labelsOf(18)).toContain("klyro:done");
  });
});
