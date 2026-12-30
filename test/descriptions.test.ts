import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { unwrap } from "../src/markdown-lines.js";
import { MIN_CLAUDE_VERSION } from "../src/runtimes/claude-code/sandbox.js";
import { runtimeDisplayNames } from "./runtime-names.js";

/**
 * Keeps the texts that say what Klyro is the same, and true of what ships
 * today. Each check returns its problems, so a case can show that it fails on
 * a wrong text.
 *
 * The constants below are the source of truth for the wording: the texts must
 * match them word for word (klyro-sh/klyro#269), so the pages cannot drift
 * apart. To reword one, change its constant first, then every text a failing
 * check names.
 */

const TAGLINE = "The autonomous engineering orchestration layer.";
const WHAT = "Klyro coordinates AI coding agents, engineering workflows and development infrastructure to take work from an engineering objective to a verified, merged change.";
const OWNER = "Your repositories. Your AI providers. Your infrastructure. Your decisions.";
const INTRO = `Klyro is ${TAGLINE.replace(/^The/, "the")} ${WHAT.replace(/^Klyro/, "It")} The AI, the tracker and the code host are pluggable providers. Today it runs Claude Code sessions and takes GitHub or Linear issues from a brief to a merged pull request.`;
const DESCRIPTION = `${TAGLINE} ${WHAT}`;
/** What the planned sentence names: the cases below use it as a runtime that is planned and does not ship. */
const PLANNED_NAME = "Manager and triage sessions on local models";
const PLANNED = `${PLANNED_NAME} are planned in [klyro-sh/klyro#272](https://github.com/klyro-sh/klyro/issues/272) and not supported yet.`;

const read = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8");
const readme = read("README.md");
const spec = unwrap(read("SPEC.md"));
const agents = unwrap(read("AGENTS.md"));
const packageJson = read("package.json");

/** `text` with every `from` replaced; fails when it holds none, so a wrong text differs from the page. */
function change(text: string, from: string, to: string): string {
  expect(text).toContain(from);
  return text.replaceAll(from, to);
}

/** The text of the `## ` section under `heading`, or "" when there is none. */
function section(text: string, heading: string): string {
  const start = `## ${heading}\n`;
  return text.split(/^(?=## )/m).find((part) => part.startsWith(start))?.slice(start.length) ?? "";
}

const taglineProblems = (text: string) => {
  const strong = [...text.matchAll(/<strong>([\s\S]*?)<\/strong>/g)].map((match) => match[1]);
  return strong.length === 1 && strong[0] === TAGLINE ? [] : ["the <strong> line is not the tagline"];
};

/** The README's opening: what Klyro does, then what stays the owner's, each a paragraph of its own under the tagline. */
const openingProblems = (text: string) => [WHAT, OWNER].filter((line) => !text.split("## ")[0]?.includes(`<p align="center">\n  ${line}\n</p>`));

/** The first paragraph under the page's title must start with the intro. */
const introProblems = (text: string) => (/^# .+\n\n(.*)/.exec(text)?.[1]?.startsWith(`${INTRO} `) ? [] : ["the first paragraph does not start with the intro"]);

const descriptionProblems = (description: unknown) => (description === DESCRIPTION ? [] : ["not the description"]);

const oldNameProblems = (text: string) => (/(?:software|coding)\s+factory/i.test(text) ? ["factory"] : []);

/** Each provider's row in the README's table: its first cell and the links it holds. */
const ROWS: Readonly<Record<string, readonly string[]>> = {
  "AI runtime": ["docs/runtimes/claude-code.md", "docs/runtimes/codex.md", "docs/runtimes/local-pi.md", "docs/runtimes/opencode.md", "docs/runtimes.md"],
  Tracker: ["docs/providers.md"],
  "Code host": ["docs/providers.md"],
};

function providersProblems(text: string): string[] {
  const body = section(text, "Providers");
  const [header, , ...rows] = body
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
  const problems: string[] = [];
  if (header?.join("|") !== "Provider|What it does|Ships today|Add one") problems.push("columns");
  if (rows.map(([name]) => name).join("|") !== Object.keys(ROWS).join("|")) problems.push("rows");
  for (const [name, links] of Object.entries(ROWS)) {
    const row = rows.find(([first]) => first === name)?.join(" ") ?? "";
    problems.push(...links.filter((link) => !row.includes(`](${link})`)).map((link) => `${name}: ${link}`));
  }
  if (!body.includes("](SPEC.md#providers)")) problems.push("SPEC.md#providers");
  if (!body.includes(PLANNED)) problems.push("planned sentence");
  return problems;
}

const DISPLAY_NAMES = runtimeDisplayNames();

/** The names the "Providers" section leaves out; the planned sentence does not count. */
const unnamedRuntimes = (text: string, names: readonly string[]) => {
  const shipped = section(text, "Providers").replace(PLANNED, "");
  return names.filter((name) => !shipped.includes(name));
};

/** The names of runtimes that ship and still stand in the planned sentence. */
const plannedButShipped = (names: readonly string[]) => names.filter((name) => PLANNED.includes(name));

const versionProblems = (text: string) => {
  const version = MIN_CLAUDE_VERSION.join(".");
  return section(text, "Requirements").includes(` ${version} or newer`) ? [] : [version];
};

/**
 * A one-time regression check: it refuses only the exact wordings klyro-sh/klyro#269
 * replaced. The pages still name Claude Code where a feature is its own, so a
 * pattern would refuse true text; new wording is a reviewer's job.
 */
const oldWordingProblems = (text: string, wordings: readonly string[]) => wordings.filter((wording) => text.includes(wording));
const README_OLD = ["Claude Code under tmux", "your Claude Code sign-in"];
const SPEC_OLD = ["One Claude Code session"];

const SESSION_RUNTIMES = "Claude Code is the default AI runtime and runs every session role; a worker can also run on Codex CLI, as a preview no real Codex has run";
const sessionRuntimeProblems = (text: string) => (section(text, "What Klyro is").includes(SESSION_RUNTIMES) ? [] : [SESSION_RUNTIMES]);

describe("the tagline", () => {
  it("is the README's bold line", () => {
    expect(taglineProblems(readme)).toEqual([]);
    expect(taglineProblems(change(readme, TAGLINE, `${TAGLINE} More.`))).toHaveLength(1);
    expect(taglineProblems(change(readme, "<strong>", "<b>"))).toHaveLength(1);
  });

  it("is followed in the README by what Klyro does and what stays the owner's", () => {
    expect(openingProblems(readme)).toEqual([]);
    expect(openingProblems(change(readme, OWNER, "Yours."))).toEqual([OWNER]);
    expect(openingProblems(change(readme, WHAT, "It works."))).toEqual([WHAT]);
  });

  it.each([
    ["SPEC.md", spec],
    ["AGENTS.md", agents],
  ])("starts %s, with what ships today", (_page, text) => {
    expect(introProblems(text)).toEqual([]);
    expect(introProblems(change(text, INTRO, INTRO.replace("orchestration", "automation")))).toHaveLength(1);
    expect(introProblems(change(text, INTRO, INTRO.replace("Today it runs", "It runs")))).toHaveLength(1);
    expect(introProblems(change(text, INTRO, `Hello. ${INTRO}`))).toHaveLength(1);
  });

  it("is the whole description of package.json and of klyro, with its second sentence", () => {
    expect(descriptionProblems(JSON.parse(packageJson).description)).toEqual([]);
    expect(descriptionProblems(buildProgram().description())).toEqual([]);
    for (const wrong of [TAGLINE, `${DESCRIPTION} More.`, undefined]) expect(descriptionProblems(wrong)).toHaveLength(1);
  });

  it("names the places of the web app in the help of klyro inbox serve", () => {
    const serve = buildProgram().commands.find((c) => c.name() === "inbox")?.commands.find((c) => c.name() === "serve");
    expect(serve?.description()).toBe("Serve the web app (Inbox, Board, Sessions, Shipped, Memory, System, Settings) on http://localhost:<port>; the scheduled job runs this");
  });

  it.each([
    ["README.md", readme],
    ["SPEC.md", spec],
    ["AGENTS.md", agents],
    ["package.json", packageJson],
  ])("has replaced the old name in %s", (_page, text) => {
    expect(oldNameProblems(text)).toEqual([]);
    for (const old of ["software factory", "coding factory"]) expect(oldNameProblems(change(text, "engineering orchestration layer", old))).toEqual(["factory"]);
  });
});

describe('the README\'s "Providers"', () => {
  it("has the table, its links and the planned sentence", () => {
    expect(providersProblems(readme)).toEqual([]);
  });

  it.each([
    ["columns", "| Ships today |", "| Today |"],
    ["rows", "| Tracker |", "| Tracker | x |\n| Other |"],
    ["AI runtime: docs/runtimes/claude-code.md", "| [Claude Code](docs/runtimes/claude-code.md),", "| Claude Code,"],
    ["AI runtime: docs/runtimes/local-pi.md", "[Local Pi](docs/runtimes/local-pi.md) for", "Local Pi for"],
    ["AI runtime: docs/runtimes/opencode.md", "[OpenCode](docs/runtimes/opencode.md) for", "OpenCode for"],
    ["AI runtime: docs/runtimes/codex.md", "[Codex CLI](docs/runtimes/codex.md) for", "Codex CLI for"],
    ["AI runtime: docs/runtimes.md", "| [docs/runtimes.md](docs/runtimes.md) |\n| Tracker", "| docs/runtimes.md |\n| Tracker"],
    ["Tracker: docs/providers.md", "(optional) | [docs/providers.md](docs/providers.md) |", "(optional) | docs/providers.md |"],
    ["Code host: docs/providers.md", "| GitHub | [docs/providers.md](docs/providers.md) |", "| GitHub | docs/providers.md |"],
    ["SPEC.md#providers", "(SPEC.md#providers)", "(SPEC.md)"],
    ["planned sentence", "and not supported yet.", "and supported."],
  ])("fails on wrong %s", (problem, from, to) => {
    expect(providersProblems(change(readme, from, to))).toContain(problem);
  });

  it("fails without a row, and without the section", () => {
    expect(providersProblems(readme.replace(/^\| Code host \|.*\n/m, ""))).toEqual(["rows", "Code host: docs/providers.md"]);
    expect(providersProblems(change(readme, "## Providers\n", "## Parts\n"))).toContain("columns");
  });

  it("names every runtime that ships, and plans none of them", () => {
    expect(DISPLAY_NAMES).toContain("Claude Code");
    expect(unnamedRuntimes(readme, DISPLAY_NAMES)).toEqual([]);
    expect(plannedButShipped(DISPLAY_NAMES)).toEqual([]);
  });

  it("fails on a runtime it does not name, or names only as planned", () => {
    expect(unnamedRuntimes(readme, [...DISPLAY_NAMES, "Made Up", PLANNED_NAME])).toEqual(["Made Up", PLANNED_NAME]);
    expect(unnamedRuntimes(change(readme, "Claude Code", "It"), DISPLAY_NAMES)).toContain("Claude Code");
    expect(plannedButShipped([...DISPLAY_NAMES, PLANNED_NAME])).toEqual([PLANNED_NAME]);
  });
});

describe("what ships today", () => {
  it("gives the minimum Claude Code version in the README's Requirements", () => {
    expect(versionProblems(readme)).toEqual([]);
    expect(versionProblems(change(readme, MIN_CLAUDE_VERSION.join("."), "1.0.0"))).toHaveLength(1);
  });

  it("has no wording that ties the sessions to one runtime", () => {
    expect(oldWordingProblems(readme, README_OLD)).toEqual([]);
    expect(oldWordingProblems(spec, SPEC_OLD)).toEqual([]);
    expect(oldWordingProblems(change(readme, "An AI session under tmux", "Claude Code under tmux"), README_OLD)).toEqual(["Claude Code under tmux"]);
    expect(oldWordingProblems(change(readme, "your AI's sign-in", "your Claude Code sign-in"), README_OLD)).toEqual(["your Claude Code sign-in"]);
    expect(oldWordingProblems(change(spec, "One AI session", "One Claude Code session"), SPEC_OLD)).toEqual(SPEC_OLD);
  });

  it('says in AGENTS.md\'s "What Klyro is" that Claude Code is the default and a worker on Codex CLI a preview', () => {
    expect(sessionRuntimeProblems(agents)).toEqual([]);
    expect(sessionRuntimeProblems(change(agents, SESSION_RUNTIMES, "Claude Code is an AI runtime"))).toHaveLength(1);
  });
});
