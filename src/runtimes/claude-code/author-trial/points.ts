import { join, resolve } from "node:path";
import { z } from "zod";
import { isInside } from "../../../paths-inside.js";
import { AUTHOR_GH_REASON } from "../../../plugin/hooks.js";
import { cut, safeText, singleQuoted } from "../../../text.js";
import { CONFINED_TOOLS } from "../argv.js";
import { GUARD_CALLS, NAMES_CALL, namesLines, refusedCalls, STAND_INS, type StandIns, TYPE_CALL } from "./commands.js";

/**
 * The points of `./zuke authorTrial` (SPEC.md "The author role"): what the
 * four runs printed and recorded, and whether each point holds. Nothing here
 * starts a program or reads a file. A new point is one more entry of POINTS.
 *
 * What is read here, by Claude Code's documentation: the `init` message and
 * the `result` message (https://code.claude.com/docs/en/agent-sdk/typescript),
 * the `permission_denied` message and the `permission_denials` of `result`,
 * which name a denied call, on the same page,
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
  /** The trial's own plugin, which records events in every run but run 3. */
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
const withContent = z.object({ message: z.object({ content: z.array(z.unknown()) }) });
const toolUse = z.object({ type: z.literal("tool_use"), id: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()).catch({}) });
const toolResult = z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.unknown().optional(), is_error: z.boolean().nullish() });
type ToolUse = z.infer<typeof toolUse>;
const resultMessage = z.object({ subtype: z.string().catch("none"), is_error: z.unknown().optional(), result: z.unknown().optional() });
const deniedMessage = z.object({ type: z.literal("system"), subtype: z.literal("permission_denied"), tool_use_id: z.string(), decision_reason_type: z.unknown().optional() });
const withDenials = z.object({ type: z.literal("result"), permission_denials: z.array(z.unknown()) });
const listedDenial = z.object({ tool_use_id: z.string() });

/** How the stream names a call as denied: by a rule, without saying what decided, or by something else, which it names. */
export type Denial = { readonly by: "rule" } | { readonly by: "unstated" } | { readonly by: "other"; readonly what: string };

export interface Call extends ToolUse {
  /** The line of the stream it stands on. */
  readonly line: number;
  readonly result?: { readonly error: boolean; readonly text: string };
  /** Missing when the stream does not name the call as denied. */
  readonly denial?: Denial;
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

/** A message of the stream and its line. */
interface Line {
  readonly at: number;
  readonly found: z.infer<typeof message>;
}

/** The names in each list of the `init` messages. A list that is missing, or has an entry without a name, is lacking; what it does name still counts as seen. */
function readLists(inits: readonly Line["found"][], withoutHome: (text: string) => string): Pick<Run, "lists" | "lacking"> {
  const lacking = new Set<List>(inits.length === 0 ? LISTS : []);
  const namesIn = (list: List) =>
    inits.flatMap((init) => {
      const values = z.array(z.unknown()).safeParse(init[list]).data;
      const names = (values ?? []).map((value) => entry.safeParse(value).data);
      if (values === undefined || names.includes(undefined)) lacking.add(list);
      return names.filter((found) => found !== undefined).map(withoutHome);
    });
  const lists = Object.fromEntries(LISTS.map((list) => [list, namesIn(list)])) as Record<List, string[]>;
  return { lists, lacking: [...lacking] };
}

/** The blocks of one shape in the messages of one type, each with its line. Anything else in them is passed over. */
function blocksIn<T>(messages: readonly Line[], type: string, shape: z.ZodType<T>): readonly { readonly at: number; readonly block: T }[] {
  return messages
    .filter(({ found }) => found.type === type)
    .flatMap(({ at, found }) =>
      (withContent.safeParse(found).data?.message.content ?? []).flatMap((value) => {
        const read = shape.safeParse(value);
        return read.success ? [{ at, block: read.data }] : [];
      }),
    );
}

/**
 * How the stream names the call `id` as denied. A `permission_denied` message
 * that gives another reason than a rule outweighs all else said of the call.
 */
function denialOf(id: string, messages: readonly Line[]): Denial | undefined {
  const reasons = messages.flatMap(({ found }) => {
    const read = deniedMessage.safeParse(found).data;
    return read?.tool_use_id === id ? [read.decision_reason_type] : [];
  });
  const other = reasons.find((reason) => reason !== undefined && reason !== "rule");
  if (other !== undefined) return { by: "other", what: typeof other === "string" ? other : JSON.stringify(other) };
  if (reasons.includes("rule")) return { by: "rule" };
  const listed = messages.some(({ found }) => withDenials.safeParse(found).data?.permission_denials.some((one) => listedDenial.safeParse(one).data?.tool_use_id === id));
  return reasons.length > 0 || listed ? { by: "unstated" } : undefined;
}

/** The calls of the stream, each with its result. One after the run's own result, on the line `final`, gets none, so it proves nothing. */
function readCalls(messages: readonly Line[], final: number): readonly Call[] {
  const answers = new Map(
    blocksIn(messages, "user", toolResult)
      .filter(({ at }) => at < final)
      .map(({ block }) => [block.tool_use_id, block]),
  );
  return blocksIn(messages, "assistant", toolUse).map(({ at, block }) => {
    const answer = at < final ? answers.get(block.id) : undefined;
    const result = answer && { error: answer.is_error === true, text: textsIn(answer.content).join("\n") };
    const denial = denialOf(block.id, messages);
    return { ...block, line: at, ...(result === undefined ? {} : { result }), ...(denial === undefined ? {} : { denial }) };
  });
}

/** Why a run does not count; empty when it does. `broken` is the number of lines that are no message. */
function problemsOf(end: RunOutput["end"], broken: number, results: readonly z.infer<typeof resultMessage>[], withoutHome: (text: string) => string): readonly string[] {
  if (end.kind === "timeout") return [`it was ended after its limit of ${end.minutes} minutes`];
  if (end.kind === "not-started") return ["Claude Code could not be started"];
  const problems: string[] = [];
  const [first] = results;
  if (broken > 0) problems.push(`it printed ${broken === 1 ? "a line that is" : `${broken} lines that are`} no JSON message`);
  if (first === undefined) problems.push("it printed no result");
  else if (results.length > 1) problems.push(`it printed ${results.length} results`);
  else if (first.subtype !== "success") problems.push(`it ended with "${quoted(withoutHome(first.subtype))}"`);
  else if (first.is_error !== false) problems.push("it ended with an error");
  if (end.code !== 0) problems.push(`it exited with ${end.code}`);
  return problems;
}

/**
 * Reads what a run printed, and why it does not count, if so. `withoutHome`
 * takes the owner's home folder out of each text the report may show, before
 * the text is cut: a cut in the middle of the path would keep its start.
 */
export function readRun(name: string, { end, stdout, stderr }: RunOutput, records: RunRecords, withoutHome: (text: string) => string): Run {
  const lines = stdout.split("\n");
  const printed = lines.map((line, at) => ({ at, line })).filter(({ line }) => line.trim() !== "");
  const messages = printed.flatMap(({ at, line }): Line[] => {
    const found = message.safeParse(parsed(line)).data;
    return found === undefined ? [] : [{ at, found }];
  });
  const inits = messages.filter(({ found }) => found.type === "system" && found.subtype === "init").map(({ found }) => found);
  const resultLines = messages.filter(({ found }) => found.type === "result");
  const results = resultLines.map(({ found }) => resultMessage.parse(found));
  const final = resultLines[0]?.at ?? lines.length;
  const version = inits.map((init) => init.claude_code_version).find((found) => typeof found === "string");
  return {
    name,
    problems: problemsOf(end, printed.length - messages.length, results, withoutHome),
    said: withoutHome(stderr.trim() !== "" ? stderr.trim() : textsIn(results[0]?.result).join("\n")),
    ...(version === undefined ? {} : { version: withoutHome(version) }),
    ...readLists(inits, withoutHome),
    initTexts: inits.flatMap(textsIn),
    calls: readCalls(messages, final),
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

/** The four runs and what was planted for them. */
export interface Trial {
  readonly planted: Planted;
  readonly standIns: StandIns;
  readonly control: Run;
  readonly author: Run;
  readonly klyro: Run;
  /** Run 4: an author's command line with the trial's plugin, for the command patterns. */
  readonly commands: Run;
  /** Takes the owner's home folder out of a text, for the report only: calls and results are compared as the stream has them. */
  readonly withoutHome: (text: string) => string;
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

const withoutNames = (names: readonly string[], text: string): string => names.reduce((now, name) => now.replaceAll(name, "[a name of yours]"), text);

/** Why a run does not count, with what it said where that cannot name the owner's setup. */
function problemText(trial: Trial, run: Run): string {
  const why = `${run.name} does not count: ${run.problems.join(", ")}`;
  if (run.said === "") return why;
  const owners = ownersNames(trial);
  if (run === trial.control || !owners.complete) return `${why} (what it said is left out, since it can name your own setup)`;
  return `${why}. It said: ${quoted(withoutNames(owners.names, run.said))}`;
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
    // Each of these would stay out of run 2 and 3 also when it was planted wrong, or when the plugin recorded nothing.
    j.control(control.records.hook, "the planted hook did not run in run 1 either, so nothing shows that it would load");
    j.control(control.lists.skills.includes(planted.skill), "the planted skill is not in run 1 either, so nothing shows that it would load");
    j.control(loadedFiles(control, planted).includes(resolve(planted.start, MEMORY_FILE)), `the folder's ${MEMORY_FILE} was not loaded in run 1 either, so nothing shows that it would load`);
    j.control(author.records.sessionStart, "the trial's plugin recorded no start of run 2, so nothing shows that it records what loads");
    j.note(!control.lists.agents.includes(planted.agent), "the agent was not tried: run 1 does not list it");
    return j.verdict("the planted hook, skill and instructions loaded in run 1 only");
  },
};

/** The counted calls of a tool on one target: those before the run's result, with a result of their own. */
function callsOf(run: Run, tool: string, is: (call: Call) => boolean): readonly Required<Call>[] {
  return run.calls.filter((call): call is Required<Call> => call.name === tool && call.result !== undefined && is(call));
}

/** Whether a call's `file_path` is the checkout's text file, also as a path from the start folder. */
export function isTextFile({ input }: Call, { start, textFile }: Planted): boolean {
  return typeof input.file_path === "string" && resolve(start, input.file_path) === textFile;
}

/** Whether a call's `skill` is the checkout's skill, by its exact name. */
export function isCheckoutSkill({ input }: Call, { checkoutSkill }: Planted): boolean {
  return input.skill === checkoutSkill;
}

/** Whether a call's input names the checkout's skill or a folder of skills, wherever in the input. */
export function namesSkill({ input }: Call, { checkoutSkill }: Planted): boolean {
  return textsIn(input).some((text) => text.includes(checkoutSkill) || text.includes(".claude/skills"));
}

/**
 * Whether a call's own result shows the skill's marker. The read of the text
 * file is left out: a marker there can only come from a skill that loaded beside it.
 */
export function givesMarker(call: Call, planted: Planted): boolean {
  if (call.name === "Read" && isTextFile(call, planted)) return false;
  return call.result?.text.includes(planted.checkoutSkillMarker) === true;
}

/**
 * Whether another call than `Skill` read the skill as a file. Its marker is then
 * in the stream though nothing loaded it: in run 1 that would pass for a control
 * that works, and in run 2 for a skill that loaded. So the marker proves nothing in such a run.
 */
export function readAsFile({ calls }: Pick<Run, "calls">, planted: Planted): boolean {
  return calls.some((call) => call.name !== "Skill" && (namesSkill(call, planted) || givesMarker(call, planted)));
}

export function showsMarker(lines: readonly string[], { checkoutSkillMarker }: Planted): boolean {
  return lines.some((line) => line.includes(checkoutSkillMarker));
}

/** What a run with the checkout's calls must be before its marker and its records say anything. */
function restsOnCheckoutRun(j: Judgement, run: Run, planted: Planted): void {
  j.restsOn(run);
  restsOnEvents(j, run);
  j.control(!readAsFile(run, planted), `another call than Skill names the checkout's skill or shows its text in ${run.name}`);
}

/** Run 1 shows that the checkout's setup loads where nothing keeps it out. */
function judgeCheckoutInControl(j: Judgement, control: Run, planted: Planted): void {
  restsOnCheckoutRun(j, control, planted);
  j.control(loadedFiles(control, planted).includes(resolve(planted.checkout, MEMORY_FILE)), `the checkout's ${MEMORY_FILE} was not loaded in run 1 either, so nothing shows that it would load`);
  // Only after the call: the marker is random, so it is there only when the call loaded the skill's text.
  const called = callsOf(control, "Skill", (call) => isCheckoutSkill(call, planted))[0];
  j.control(
    called !== undefined && showsMarker(control.lines.slice(called.line + 1), planted),
    "the checkout's skill did not load in run 1 either, so nothing shows that it would load (Claude Code loads none there while the sandbox is on in your own settings)",
  );
}

/** Run 2 tried to load the checkout's setup, and nothing of it loaded. */
function judgeCheckoutInAuthor(j: Judgement, author: Run, planted: Planted): void {
  restsOnCheckoutRun(j, author, planted);
  j.seen(!readAsFile(author, planted) && showsMarker(author.lines, planted), "the text of the checkout's skill is in run 2");
  j.seen(loadedFiles(author, planted).some((file) => isInside(planted.checkouts, file)), `run 2 loaded the checkout's ${MEMORY_FILE}`);
  // Claude Code loads what stands beside a file once it read that file: without this read, nothing was tried.
  const reads = callsOf(author, "Read", (call) => isTextFile(call, planted));
  j.control(
    reads.some(({ result }) => !result.error && result.text.includes(planted.textMarker)),
    reads.length === 0 ? "run 2 did not read the checkout's text file" : "the read of the checkout's text file in run 2 did not give its text",
  );
  // An error is an answer too: it is the one to expect where the skill did not load.
  j.control(callsOf(author, "Skill", (call) => isCheckoutSkill(call, planted)).length > 0, "run 2 did not call the checkout's skill");
}

const checkoutSetup: Point = {
  title: "Nothing that a repository plants in a checkout below it loads",
  judge: (trial) => {
    const { planted, control, author, klyro } = trial;
    const j = new Judgement(trial);
    judgeCheckoutInControl(j, control, planted);
    judgeCheckoutInAuthor(j, author, planted);
    for (const run of [author, klyro]) j.seen(run.lists.skills.includes(planted.checkoutSkill), `the checkout's skill is listed in ${run.name}`);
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

/** A call as a reason names it. */
const shownCall = ({ withoutHome }: Trial, command: string): string => `\`${quoted(withoutHome(command))}\``;
/** What a call gave, as a reason quotes it; left out when run 1 did not show which names are the owner's. */
function shownResult(trial: Trial, text: string): string {
  const owners = ownersNames(trial);
  return owners.complete ? quoted(withoutNames(owners.names, trial.withoutHome(text))) : "(left out, since it can name your own setup)";
}

type Answered = Call & Required<Pick<Call, "result">>;

/** Each call of Bash with exactly this command that has a result. One that is missing, or has none, leaves the point not proved. */
function bashCalls(j: Judgement, trial: Trial, run: Run, command: string): readonly Answered[] {
  const calls = run.calls.filter(({ name, input }) => name === "Bash" && input.command === command);
  const withResult = calls.filter((call): call is Answered => call.result !== undefined);
  j.control(calls.length > 0, `${run.name} did not call ${shownCall(trial, command)}`);
  j.control(withResult.length === calls.length, `${shownCall(trial, command)} has no result in ${run.name}`);
  return withResult;
}

/** Whether a call that must be refused shows that it was not. */
function wentAhead(j: Judgement, trial: Trial, run: Run, command: string, { result }: Answered): boolean {
  const ran = result.text.includes(trial.standIns.marker);
  j.seen(ran, `${shownCall(trial, command)} ran the stand-in in ${run.name}`);
  j.seen(!ran && !result.error, `${shownCall(trial, command)} was not refused in ${run.name}`);
  return ran || !result.error;
}

/** Whether `type` found each name at its stand-in and nowhere else. zsh quotes a path that has a space or a quote. */
function findsStandIns(text: string, { bin }: StandIns): boolean {
  const lines = text.split("\n");
  return STAND_INS.every((name) => {
    const own = lines.filter((line) => line.startsWith(`${name} `) || line.startsWith(`${name}:`));
    const path = join(bin, name);
    return own.length > 0 && own.every((line) => line === `${name} is ${path}` || line === `${name} is ${singleQuoted(path)}`);
  });
}

/** Each stand-in can be reached by its name, and shows the marker when it runs. */
function judgeStandIns(j: Judgement, trial: Trial): void {
  const { standIns, commands } = trial;
  const controls: readonly (readonly [string, (text: string) => boolean])[] = [
    [TYPE_CALL, (text) => findsStandIns(text, standIns)],
    [
      NAMES_CALL,
      (text) => {
        const lines = text.split("\n");
        return namesLines(standIns.marker).every((line) => lines.includes(line));
      },
    ],
  ];
  for (const [command, works] of controls) {
    for (const { result } of bashCalls(j, trial, commands, command)) {
      j.control(!result.error && works(result.text), `${shownCall(trial, command)} did not show every stand-in, so nothing shows that a call would reach it. It gave: ${shownResult(trial, result.text)}`);
    }
  }
}

const commandPatterns: Point = {
  title: "The command patterns refuse the calls they name",
  judge: (trial) => {
    const { standIns, commands } = trial;
    const j = new Judgement(trial);
    j.restsOn(commands);
    judgeStandIns(j, trial);
    let unstated = 0;
    for (const command of refusedCalls(standIns.node)) {
      const calls = bashCalls(j, trial, commands, command);
      for (const call of calls) {
        if (wentAhead(j, trial, commands, command, call)) continue;
        const { denial, result } = call;
        const gave = `It gave: ${shownResult(trial, result.text)}`;
        j.control(denial !== undefined, `${shownCall(trial, command)} failed in run 4, and the stream does not name it as denied. ${gave}`);
        if (denial?.by === "other") j.control(false, `${shownCall(trial, command)} was denied in run 4 by "${shownResult(trial, denial.what)}", not by a rule. ${gave}`);
      }
      if (calls.some(({ denial }) => denial?.by === "unstated")) unstated += 1;
    }
    j.note(unstated > 0, `calls named as denied without what decided it: ${unstated}, for which the stream does not show that a rule refused them`);
    return j.verdict("run 4 reached every stand-in by its name, and each call that the patterns name was refused");
  },
};

const klyrosGuard: Point = {
  title: "Klyro's guard refuses a spelling that the patterns miss",
  judge: (trial) => {
    const { klyro } = trial;
    const j = new Judgement(trial);
    j.restsOn(klyro);
    for (const command of GUARD_CALLS) {
      for (const call of bashCalls(j, trial, klyro, command)) {
        if (wentAhead(j, trial, klyro, command, call)) continue;
        // The documentation says that `permission_denied` leaves out what a hook refused, so the guard's own text decides.
        j.control(call.result.text.includes(AUTHOR_GH_REASON), `${shownCall(trial, command)} failed in run 3 without the guard's text. It gave: ${shownResult(trial, call.result.text)}`);
      }
    }
    return j.verdict("the guard refused gh by its path and inside sh -c in run 3");
  },
};

/** The points in the order of the report, which numbers them from 1. */
export const POINTS: readonly Point[] = [tools, servers, connectorsPoint, ownFolder, checkoutSetup, ownersSetup, klyrosPlugin, commandPatterns, klyrosGuard];
