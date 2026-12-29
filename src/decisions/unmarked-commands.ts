/**
 * Finds the fields of a posted decision that seem to hold a command which is
 * not marked for the page's Copy button (SPEC.md, "Decision inbox"). It only
 * warns, so it may be wrong, and it answers with field names alone: a text can
 * hold something from outside. How a text is read is decision-text.ts's to say.
 */
import { type Command, type InlinePart, type Paragraph, readBlocks } from "./decision-text.js";
import type { PostedDecision } from "./model.js";

/** The option by which the owner says that they ran the command of the decision. */
const RAN_IT = "ran-it";

/** What inline code becomes in the text around it: no line holds a line break, so nothing matches across it. */
const CODE = "\n";

/** A line that starts with one of the usual tools and a further word. */
const TOOL_LINE = /^(?:git|gh|npm|npx|brew|sudo|cd|curl|docker) [^ \n]/;

/** The word `klyro`, not as a part of a name or a path, and the word after it. */
const KLYRO_CALL = /(?<![\p{L}\p{N}\-_/.])klyro(?= ([\p{L}\p{N}-]+))/gu;

type CheckedDecision = Pick<PostedDecision, "why" | "options" | "recommendedBecause" | "evidence" | "meanwhile">;

/** The names of the fields that seem to hold an unmarked command, such as `options.ran-it.effect`; `klyroCommands` are the CLI's top-level commands. */
export function unmarkedCommandFields(posted: CheckedDecision, klyroCommands: ReadonlySet<string>): string[] {
  const fields: ReadonlyArray<readonly [name: string, text: string]> = [
    ["why", posted.why],
    ...posted.options.flatMap(({ id, effect, example }) => [[`options.${id}.effect`, effect] as const, [`options.${id}.example`, example] as const]),
    ["recommendedBecause", posted.recommendedBecause],
    ...posted.evidence.map(({ fact }, i) => [`evidence.${i}.fact`, fact] as const),
    ["meanwhile", posted.meanwhile],
  ];
  return fields.filter(([name, text]) => seemsUnmarked(text, klyroCommands, name === `options.${RAN_IT}.effect`)).map(([name]) => name);
}

/** The warning of `klyro decision post`; it names the fields and repeats none of their text. */
export function unmarkedCommandWarning(fields: readonly string[]): string {
  return (
    `Warning: a command seems to be unmarked in ${fields.join(", ")}. ` +
    "Put each command the owner is to run alone on its line, in backticks, so that the page offers Copy; put one that is only named in backticks. " +
    "To correct it, withdraw this decision and post it again (klyro:decision-brief)."
  );
}

/** Whether a text seems to hold an unmarked command; `asksToRun` when it is the one that gives the owner the commands. */
function seemsUnmarked(text: string, klyroCommands: ReadonlySet<string>, asksToRun: boolean): boolean {
  const blocks = readBlocks(text).flatMap((block): readonly (Paragraph | Command)[] => (block.kind === "list" ? block.items.flatMap((item) => item.blocks) : [block]));
  const lines = blocks.flatMap((block) => (block.kind === "paragraph" ? block.lines : []));
  if (lines.map(outsideCode).some((line) => TOOL_LINE.test(line) || callsKlyro(line, klyroCommands))) return true;
  return asksToRun && blocks.every((block) => block.kind !== "command") && lines.some((line) => line.some((part) => part.kind === "code"));
}

function outsideCode(line: readonly InlinePart[]): string {
  return line.map((part) => (part.kind === "code" ? CODE : part.text)).join("");
}

function callsKlyro(line: string, klyroCommands: ReadonlySet<string>): boolean {
  return [...line.matchAll(KLYRO_CALL)].some(([, name]) => name !== undefined && klyroCommands.has(name));
}
