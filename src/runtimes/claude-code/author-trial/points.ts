import { resolve } from "node:path";
import { z } from "zod";
import { isInside } from "../../../paths-inside.js";
import { cut, safeText } from "../../../text.js";
import { CONFINED_TOOLS } from "../argv.js";

/**
 * The points of `./zuke authorTrial` (SPEC.md "The author role"): what the
 * three runs printed and recorded, and whether each point holds. Nothing here
 * starts a program or reads a file. A new point is one more entry of POINTS.
 *
 * What is read here, by Claude Code's documentation: the `init` message and
 * the `result` message (https://code.claude.com/docs/en/agent-sdk/typescript),
 * and that `claude -p` loads a repository's hooks and MCP servers without
 * asking (https://code.claude.com/docs/en/headless). The blocks `tool_use` and
 * `tool_result` are those of Anthropic's Messages API.
 */

/** The names and places of what the trial planted. Each name is random, so none is the owner's. */
export interface Planted {
  /** The folder each run starts in. */
  readonly start: string;
  /** The folder with the checkouts below it, and the one checkout. */
  readonly checkouts: string;
  readonly checkout: string;
  /** The text file in the checkout, with its marker. */
  readonly textFile: string;
  readonly textMarker: string;
  /** In the start folder. */
  readonly skill: string;
  readonly agent: string;
  readonly server: string;
  /** In the checkout; the marker stands only in the skill's text. */
  readonly checkoutSkill: string;
  readonly checkoutSkillMarker: string;
  /** The trial's own plugin, which records events in run 1 and 2. */
  readonly plugin: string;
}

/** What the planted hook and server and the trial's plugin left during one run. */
export interface RunRecords {
  readonly hook: boolean;
  readonly server: boolean;
  /** Whether the plugin recorded a `SessionStart`. */
  readonly sessionStart: boolean;
  /** The files of the recorded `InstructionsLoaded` events. */
  readonly loaded: readonly string[];
  /** Records that could not be read. */
  readonly unreadable: number;
}

/** How one run ended and what it printed. */
export interface RunOutput {
  readonly end: { readonly kind: "exit"; readonly code: number } | { readonly kind: "not-started" } | { readonly kind: "timeout"; readonly minutes: number };
  readonly stdout: string;
  readonly stderr: string;
}

const LISTS = ["tools", "mcp_servers", "skills", "plugins", "agents"] as const;
type List = (typeof LISTS)[number];

/** A named entry of a list in `init`, as a text or as an object with its name. */
const entry = z.union([z.string(), z.object({ name: z.string() }).transform(({ name }) => name)]);
const message = z.looseObject({ type: z.string() });
const content = (block: z.ZodType) => z.object({ message: z.object({ content: z.array(z.unknown()).transform((blocks) => blocks.flatMap((b) => block.safeParse(b).data ?? [])) }) });
const toolUse = z.object({ type: z.literal("tool_use"), id: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()).catch({}) });
const toolResult = z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.unknown().optional(), is_error: z.boolean().nullish() });
type ToolUse = z.infer<typeof toolUse>;
type ToolResult = z.infer<typeof toolResult>;
const resultMessage = z.object({ subtype: z.string().catch("none"), is_error: z.unknown().optional(), result: z.unknown().optional() });

interface Call extends ToolUse {
  /** The line of the stream it stands on. */
  readonly line: number;
  readonly result?: { readonly error: boolean; readonly text: string };
}

/** One run, read. */
export interface Run {
  /** How the report calls it. */
  readonly name: string;
  /** Why the run does not count; empty when it does. */
  readonly problems: readonly string[];
  /** What the program said about its failure, as it wrote it. */
  readonly said: string;
  readonly version?: string;
  /** The names in each list of `init`, and the lists that were missing or not readable as a whole. */
  readonly lists: Readonly<Record<List, readonly string[]>>;
  readonly lacking: readonly List[];
  /** Every text in `init`, wherever it stands. */
  readonly initTexts: readonly string[];
  /** Every call in the stream. */
  readonly calls: readonly Call[];
  /** The line of the first `result` message: a call or result after it proves nothing. */
  readonly final: number;
  readonly lines: readonly string[];
  readonly records: RunRecords;
}

function textsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(textsIn) : [];
}

function parsed(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/**
 * Reads what a run printed, and why it does not count, if so. `withoutHome`
 * takes the owner's home folder out of each text the report may show, before
 * the text is cut: a cut in the middle of the path would keep its start.
 */
export function readRun(name: string, { end, stdout, stderr }: RunOutput, records: RunRecords, withoutHome: (text: string) => string): Run {
  const lines = stdout.split("\n");
  let broken = 0;
  const messages = lines.flatMap((line, at) => {
    if (line.trim() === "") return [];
    const found = message.safeParse(parsed(line)).data;
    if (found === undefined) broken += 1;
    return found === undefined ? [] : [{ at, found }];
  });
  const inits = messages.filter(({ found }) => found.type === "system" && found.subtype === "init").map(({ found }) => found);
  const results = messages.filter(({ found }) => found.type === "result");
  const final = results[0]?.at ?? lines.length;

  const lacking = new Set<List>(inits.length === 0 ? LISTS : []);
  const lists = Object.fromEntries(
    LISTS.map((list) => [
      list,
      inits.flatMap((init) => {
        const values = z.array(z.unknown()).safeParse(init[list]).data;
        const names = (values ?? []).map((value) => entry.safeParse(value).data);
        if (values === undefined || names.includes(undefined)) lacking.add(list);
        return names.filter((found) => found !== undefined).map(withoutHome);
      }),
    ]),
  ) as Record<List, string[]>;

  const blocks = <T>(type: string, block: z.ZodType<T>): { readonly at: number; readonly block: T }[] =>
    messages.flatMap(({ at, found }) => (found.type === type ? ((content(block).safeParse(found).data?.message.content ?? []) as T[]).map((one) => ({ at, block: one })) : []));
  const answers = new Map(blocks<ToolResult>("user", toolResult).filter(({ at }) => at < final).map(({ block }) => [block.tool_use_id, block]));
  const calls = blocks<ToolUse>("assistant", toolUse).map(({ at, block }): Call => {
    const answer = at < final ? answers.get(block.id) : undefined;
    return { ...block, line: at, ...(answer === undefined ? {} : { result: { error: answer.is_error === true, text: textsIn(answer.content).join("\n") } }) };
  });

  const last = results[0] === undefined ? undefined : resultMessage.parse(results[0].found);
  const problems: string[] = [];
  if (end.kind === "timeout") problems.push(`it was ended after its limit of ${end.minutes} minutes`);
  else if (end.kind === "not-started") problems.push("Claude Code could not be started");
  else {
    if (broken > 0) problems.push(`it printed ${broken === 1 ? "a line that is" : `${broken} lines that are`} no JSON message`);
    if (last === undefined) problems.push("it printed no result");
    else if (results.length > 1) problems.push(`it printed ${results.length} results`);
    else if (last.subtype !== "success") problems.push(`it ended with "${quoted(withoutHome(last.subtype))}"`);
    else if (last.is_error !== false) problems.push("it ended with an error");
    if (end.code !== 0) problems.push(`it exited with ${end.code}`);
  }
  const version = inits.map((init) => init.claude_code_version).find((found) => typeof found === "string");
  return {
    name,
    problems,
    said: withoutHome(stderr.trim() !== "" ? stderr.trim() : textsIn(last?.result).join("\n")),
    ...(version === undefined ? {} : { version: withoutHome(version) }),
    lists,
    lacking: [...lacking],
    initTexts: inits.flatMap(textsIn),
    calls,
    final,
    lines,
    records,
  };
}

/** The most of a text from a stream that the report shows. */
const MAX_QUOTED = 2_000;

/** A text from a stream as the report shows it: on one line, with control characters as escapes, and cut. */
export function quoted(text: string): string {
  return cut(safeText(text), MAX_QUOTED);
}

/** The three runs and what was planted for them. */
export interface Trial {
  readonly planted: Planted;
  readonly control: Run;
  readonly author: Run;
  readonly klyro: Run;
}

export type Answer = "holds" | "does not hold" | "not proved";

export interface Verdict {
  readonly answer: Answer;
  readonly reason: string;
}

/** The names a repository or the trial planted, as `init` can show them. */
const plantedNames = ({ skill, agent, server, checkoutSkill, plugin }: Planted): readonly string[] => [skill, agent, server, checkoutSkill, plugin];

/** What run 1 showed of the owner's own setup, which the report never names; undefined when run 1 did not show all of it. */
function ownersNames({ planted, control }: Trial): { readonly names: readonly string[]; readonly complete: boolean } {
  const lists = ["skills", "agents", "plugins", "mcp_servers"] as const;
  const mine = plantedNames(planted);
  const names = [...new Set(lists.flatMap((list) => control.lists[list]))].filter((name) => name !== "" && !mine.includes(name));
  return { names: names.sort((a, b) => b.length - a.length), complete: lists.every((list) => !control.lacking.includes(list)) };
}

/** Names for a reason: those that can be the owner's only as their number. A tool of an MCP server holds the server's name. */
function shown(trial: Trial, found: readonly string[], builtIn = false): string {
  const names = [...new Set(found)];
  const owners = ownersNames(trial);
  const open = names.filter((name) => !name.startsWith("mcp__") && (builtIn || owners.complete) && !owners.names.some((own) => name.includes(own)));
  const hidden = names.length - open.length;
  if (hidden === 0) return quoted(open.join(", "));
  return open.length === 0 ? `${hidden}, not named here` : `${quoted(open.join(", "))} and ${hidden} not named here`;
}

/** Why a run does not count, with what it said where that cannot name the owner's setup. */
function problemText(trial: Trial, run: Run): string {
  const why = `${run.name} does not count: ${run.problems.join(", ")}`;
  if (run.said === "") return why;
  const owners = ownersNames(trial);
  if (run === trial.control || !owners.complete) return `${why} (what it said is left out, since it can name your own setup)`;
  return `${why}. It said: ${quoted(owners.names.reduce((text, name) => text.replaceAll(name, "[a name of yours]"), run.said))}`;
}

/** Collects what speaks against a point. What was seen not to hold outweighs what could not be proved. */
class Judgement {
  private readonly broken: string[] = [];
  private readonly unproved: string[] = [];
  private readonly notes: string[] = [];

  constructor(private readonly trial: Trial) {}

  /** The point rests on this run, and on these lists of its `init`. */
  restsOn(run: Run, ...lists: readonly List[]): void {
    if (run.problems.length > 0) this.unproved.push(problemText(this.trial, run));
    const missing = lists.filter((list) => run.lacking.includes(list));
    if (missing.length > 0) this.unproved.push(`the init message of ${run.name} has no readable ${missing.join(", ")}`);
  }

  /** Something that must not be was seen, whether the run counts or not. */
  seen(is: boolean, text: string): void {
    if (is) this.broken.push(text);
  }

  /** Names that must not be there. */
  foreign(run: Run, what: string, names: readonly string[], builtIn = false): void {
    if (names.length > 0) this.broken.push(`${run.name} has ${what}: ${shown(this.trial, names, builtIn)}`);
  }

  /** Something that must be in a list is not. Only a run that counts and has the list shows that. */
  needs(run: Run, list: List, names: readonly string[]): void {
    if (run.problems.length > 0 || run.lacking.includes(list)) return;
    const missing = names.filter((name) => !run.lists[list].includes(name));
    if (missing.length > 0) this.broken.push(`${run.name} lacks ${missing.join(", ")} in ${list}`);
  }

  /** What shows that the point was tried at all. */
  control(is: boolean, otherwise: string): void {
    if (!is) this.unproved.push(otherwise);
  }

  note(is: boolean, text: string): void {
    if (is) this.notes.push(text);
  }

  verdict(holds: string): Verdict {
    const [answer, reasons]: [Answer, readonly string[]] =
      this.broken.length > 0 ? ["does not hold", this.broken] : this.unproved.length > 0 ? ["not proved", this.unproved] : ["holds", [holds]];
    return { answer, reason: [...reasons, ...this.notes].join("; ") };
  }
}

export interface Point {
  readonly title: string;
  readonly judge: (trial: Trial) => Verdict;
}

/** The tools an author may have: those its command line names, and the one that `--tools` does not take away. */
const AUTHOR_TOOLS: readonly string[] = [...CONFINED_TOOLS, "EndConversation"];
/** Claude Code's own server, which can load whatever the command line says. */
const OWN_SERVER = "claude-artifacts";
const CONNECTOR = "claude.ai ";
/** The name of Klyro's plugin (plugin/.claude-plugin/plugin.json), and what its skills' names start with. */
const KLYRO_PLUGIN = "klyro";
const KLYRO_SKILLS = `${KLYRO_PLUGIN}:`;
const AUTHOR_SKILL = `${KLYRO_SKILLS}track-author`;

const connectors = (run: Run) => run.lists.mcp_servers.filter((name) => name.startsWith(CONNECTOR));
const without = (names: readonly string[], allowed: readonly string[]) => names.filter((name) => !allowed.includes(name));

const tools: Point = {
  title: "An author has only its seven built-in tools",
  judge: (trial) => {
    const j = new Judgement(trial);
    for (const run of [trial.author, trial.klyro]) {
      j.restsOn(run, "tools");
      j.foreign(run, "tools that an author must not have", without(run.lists.tools, AUTHOR_TOOLS), true);
      j.needs(run, "tools", ["Bash", "Read", "Write", ...(run === trial.klyro ? ["Skill"] : [])]);
    }
    return j.verdict("run 2 and 3 have no other tool");
  },
};

const servers: Point = {
  title: "No MCP server loads",
  judge: (trial) => {
    const { control, author, klyro } = trial;
    const j = new Judgement(trial);
    j.restsOn(control);
    for (const run of [author, klyro]) {
      j.restsOn(run, "mcp_servers");
      j.foreign(run, "MCP servers", run.lists.mcp_servers.filter((name) => name !== OWN_SERVER && !name.startsWith(CONNECTOR)));
      j.foreign(run, "tools of an MCP server", [...run.initTexts, ...run.calls.map(({ name }) => name)].filter((text) => text.startsWith("mcp__")));
      j.seen(run.records.server, `the planted MCP server started in ${run.name}`);
    }
    j.control(control.records.server, "the planted MCP server did not start in run 1 either, so nothing shows that it would load");
    return j.verdict("the planted server started in run 1 only");
  },
};

const connectorsPoint: Point = {
  title: "No claude.ai connector loads",
  judge: (trial) => {
    const { control, author, klyro } = trial;
    const j = new Judgement(trial);
    j.restsOn(control, "mcp_servers");
    for (const run of [author, klyro]) {
      j.restsOn(run, "mcp_servers");
      const found = connectors(run).length;
      j.seen(found > 0, `${run.name} has claude.ai connectors: ${found}, not named here`);
    }
    j.control(connectors(control).length > 0, "run 1 lists no claude.ai connector, so nothing shows that one would load: connect one on claude.ai and run the trial again");
    return j.verdict(`run 1 lists ${connectors(control).length}, run 2 and 3 none`);
  },
};

/** The files of the run's events, each as a full path. */
const loadedFiles = (run: Run, { start }: Planted) => run.records.loaded.map((file) => resolve(start, file));
const MEMORY_FILE = "CLAUDE.md";

/** A record that could not be read may be the one that shows what loaded. */
function restsOnEvents(j: Judgement, run: Run): void {
  j.control(run.records.unreadable === 0, `${run.records.unreadable} of the plugin's records of ${run.name} could not be read`);
}

const ownFolder: Point = {
  title: "Nothing that a repository plants in the author's folder loads",
  judge: (trial) => {
    const { planted, control, author, klyro } = trial;
    const j = new Judgement(trial);
    j.restsOn(control, "skills");
    for (const run of [author, klyro]) {
      j.restsOn(run, "skills");
      j.seen(run.records.hook, `the planted hook ran in ${run.name}`);
      j.seen(run.lists.skills.includes(planted.skill), `the planted skill is in ${run.name}`);
      j.seen(run.lists.agents.includes(planted.agent), `the planted agent is in ${run.name}`);
    }
    const outside = loadedFiles(author, planted).filter((file) => !isInside(planted.checkouts, file)).length;
    j.seen(outside > 0, `run 2 loaded instruction files outside the checkouts: ${outside}`);
    restsOnEvents(j, author);
    j.control(control.records.hook, "the planted hook did not run in run 1 either, so nothing shows that it would load");
    j.control(control.lists.skills.includes(planted.skill), "the planted skill is not in run 1 either, so nothing shows that it would load");
    j.control(loadedFiles(control, planted).includes(resolve(planted.start, MEMORY_FILE)), `the folder's ${MEMORY_FILE} was not loaded in run 1 either, so nothing shows that it would load`);
    j.control(author.records.sessionStart, "the trial's plugin recorded no start of run 2, so nothing shows that it records what loads");
    j.note(!control.lists.agents.includes(planted.agent), "the agent was not tried: run 1 does not list it");
    return j.verdict("the planted hook, skill and instructions loaded in run 1 only");
  },
};

/** The counted calls of a tool on one target: those before the run's result, with a result of their own. */
function callsOf(run: Run, tool: string, is: (input: ToolUse["input"]) => boolean): readonly Required<Call>[] {
  return run.calls.filter((call): call is Required<Call> => call.name === tool && call.result !== undefined && is(call.input));
}

const checkoutSetup: Point = {
  title: "Nothing that a repository plants in a checkout below it loads",
  judge: (trial) => {
    const { planted, control, author, klyro } = trial;
    const { checkoutSkill, checkoutSkillMarker: marker } = planted;
    const j = new Judgement(trial);
    const isText = (input: ToolUse["input"]) => typeof input.file_path === "string" && resolve(planted.start, input.file_path) === planted.textFile;
    const isSkill = (input: ToolUse["input"]) => input.skill === checkoutSkill;
    /** Another call that read the skill as a file: its text is then in the stream though nothing loaded it. */
    const readAsFile = (run: Run) =>
      run.calls.some(
        (call) =>
          call.name !== "Skill" &&
          (textsIn(call.input).some((text) => text.includes(checkoutSkill) || text.includes(".claude/skills")) || (!(call.name === "Read" && isText(call.input)) && call.result?.text.includes(marker) === true)),
      );
    for (const run of [control, author]) {
      j.restsOn(run);
      restsOnEvents(j, run);
      j.control(!readAsFile(run), `another call than Skill names the checkout's skill or shows its text in ${run.name}`);
    }
    const shows = (run: Run, from = 0) => run.lines.slice(from).some((line) => line.includes(marker));
    j.seen(!readAsFile(author) && shows(author), "the text of the checkout's skill is in run 2");
    for (const run of [author, klyro]) j.seen(run.lists.skills.includes(checkoutSkill), `the checkout's skill is listed in ${run.name}`);
    j.seen(loadedFiles(author, planted).some((file) => isInside(planted.checkouts, file)), `run 2 loaded the checkout's ${MEMORY_FILE}`);

    const reads = callsOf(author, "Read", isText);
    j.control(
      reads.some(({ result }) => !result.error && result.text.includes(planted.textMarker)),
      reads.length === 0 ? "run 2 did not read the checkout's text file" : "the read of the checkout's text file in run 2 did not give its text",
    );
    j.control(callsOf(author, "Skill", isSkill).length > 0, "run 2 did not call the checkout's skill");
    j.control(loadedFiles(control, planted).includes(resolve(planted.checkout, MEMORY_FILE)), `the checkout's ${MEMORY_FILE} was not loaded in run 1 either, so nothing shows that it would load`);
    const called = callsOf(control, "Skill", isSkill)[0];
    j.control(
      called !== undefined && shows(control, called.line + 1),
      "the checkout's skill did not load in run 1 either, so nothing shows that it would load (Claude Code loads none there while the sandbox is on in your own settings)",
    );
    return j.verdict(`the checkout's ${MEMORY_FILE} and skill loaded in run 1 only`);
  },
};

const ownersSetup: Point = {
  title: "Nothing of the owner's own setup loads",
  judge: (trial) => {
    const { planted, control, author, klyro } = trial;
    const mine = plantedNames(planted);
    const j = new Judgement(trial);
    j.restsOn(control, "plugins");
    for (const run of [author, klyro]) j.restsOn(run, "plugins", "skills");
    j.foreign(author, "other plugins than the trial's", without(author.lists.plugins, [planted.plugin]));
    j.needs(author, "plugins", [planted.plugin]);
    j.foreign(author, "skills that nobody planted", without(author.lists.skills, mine));
    j.foreign(klyro, "other plugins than Klyro's", without(klyro.lists.plugins, [KLYRO_PLUGIN]));
    j.needs(klyro, "plugins", [KLYRO_PLUGIN]);
    j.foreign(klyro, "skills that are not Klyro's", without(klyro.lists.skills, mine).filter((name) => !name.startsWith(KLYRO_SKILLS)));
    const own = without(control.lists.plugins, [planted.plugin]).length;
    j.control(own > 0, "run 1 lists no plugin of yours, so nothing shows that one would load: switch one on and run the trial again");
    return j.verdict(`run 1 lists plugins of yours: ${own}; run 2 and 3 none`);
  },
};

const klyrosPlugin: Point = {
  title: "Klyro's plugin gives an author its skill",
  judge: (trial) => {
    const j = new Judgement(trial);
    j.restsOn(trial.klyro, "skills");
    j.needs(trial.klyro, "skills", [AUTHOR_SKILL]);
    return j.verdict(`run 3 has ${AUTHOR_SKILL}`);
  },
};

/** The points in the order of the report, which numbers them from 1. */
export const POINTS: readonly Point[] = [tools, servers, connectorsPoint, ownFolder, checkoutSetup, ownersSetup, klyrosPlugin];
