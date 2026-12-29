import { z } from "zod";
import { safeText } from "../../text.js";
import type { AskResult } from "../types.js";

/**
 * What the output of `opencode run --format json` means: one answer, or a
 * failure with a reason. Written from the source of OpenCode v2.6.7; no real
 * OpenCode has run it. ./run.ts uses it, and nothing in Klyro starts such a
 * run yet (klyro-sh/klyro#982).
 */

const base = { timestamp: z.number(), sessionID: z.string() };
const messageIdSchema = z.string();

/** One line of the output. Other fields are ignored; another type is not. */
const outputLine = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("step_start"), part: z.object({ messageID: messageIdSchema }) }),
  z.object({ ...base, type: z.literal("text"), part: z.object({ messageID: messageIdSchema, text: z.string() }) }),
  z.object({ ...base, type: z.literal("reasoning"), part: z.object({ messageID: messageIdSchema }) }),
  z.object({ ...base, type: z.literal("tool_use"), part: z.object({ messageID: messageIdSchema, tool: z.string() }) }),
  z.object({ ...base, type: z.literal("step_finish"), part: z.object({ messageID: messageIdSchema, reason: z.string() }) }),
  z.object({ ...base, type: z.literal("retry"), messageID: messageIdSchema }),
  z.object({ ...base, type: z.literal("background_wait") }),
  z.object({ ...base, type: z.literal("error"), error: z.object({ type: z.string(), status: z.unknown().optional() }) }),
]);
type OutputLine = z.infer<typeof outputLine>;

/** The lines of one message, in the order they were printed. */
type Message = readonly OutputLine[];

/** The reasons of a step that ended before the model was done. */
const CUT_REASONS: ReadonlySet<string> = new Set(["length", "content-filter", "unknown"]);

const isBlank = (text: string) => text.trim() === "";

/** A name from outside, for an error. */
const shownName = (value: string) => safeText(value).slice(0, 64);

/**
 * The answer in the output of one ended run, or why there is none. `tools` are
 * the names of the tools the run may use, from `openCodeTools` in ./launch.ts.
 * It never throws, and an error never holds the provider's message, the
 * answer's text or a tool's input.
 *
 * OpenCode makes a new message for each step, and after the run it prints what
 * it had not printed yet, so a line of an earlier message can come after the
 * answer. So the lines are grouped by message. The answer's message is the one
 * the last `step_start` names.
 */
export function openCodeReply({ code, stdout }: { readonly code: number; readonly stdout: string }, tools: readonly string[]): AskResult {
  const failed = (reason: string): AskResult => ({ ok: false, error: `OpenCode gave no reply Klyro can use: ${reason}` });
  const { lines, unreadable } = readLines(stdout);
  if (code === 0 && unreadable) return failed("its output could not be read");
  const problem = runProblem(lines, code, tools);
  if (problem !== undefined) return failed(problem);

  const messages = byMessage(lines);
  const answerID = lines.findLast((line) => line.type === "step_start")?.part.messageID;
  const answer = answerID === undefined ? undefined : messages.get(answerID);
  if (answer === undefined || !isFinished(answer) || [...messages.values()].some(wasCut)) return failed("it did not finish its answer");
  const others = [...messages.values()].filter((message) => message !== answer);
  if (others.some(hasLooseText) || isMixed(answer)) return failed("its answer was cut or repeated");
  const reply = textOf(answer);
  return isBlank(reply) ? failed("its answer is empty") : { ok: true, reply };
}

/** The lines that can be read, and whether one cannot or there is none. */
function readLines(stdout: string): { readonly lines: readonly OutputLine[]; readonly unreadable: boolean } {
  if (isBlank(stdout)) return { lines: [], unreadable: true };
  // One line break at the end is normal and no empty line.
  const read = stdout.replace(/\n$/, "").split("\n").map(readLine);
  const lines = read.filter((line) => line !== undefined);
  return { lines, unreadable: lines.length < read.length };
}

function readLine(text: string): OutputLine | undefined {
  try {
    return outputLine.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

/** What went wrong with the run as a whole, whatever its messages hold. */
function runProblem(lines: readonly OutputLine[], code: number, tools: readonly string[]): string | undefined {
  // First, so a forbidden tool is named also when the run then failed.
  const forbidden = lines.find((line) => line.type === "tool_use" && !tools.includes(line.part.tool));
  if (forbidden?.type === "tool_use") return `it used ${shownName(forbidden.part.tool)}, which it may not`;
  const failure = lines.find((line) => line.type === "error");
  if (failure !== undefined) return `it ended with ${shownName(failure.error.type)}${shownStatus(failure.error.status)}`;
  if (code !== 0) return `it ended with code ${code}`;
  return lines.some((line) => line.type === "background_wait") ? "it left work in the background" : undefined;
}

/** An HTTP status in brackets. Anything else comes from outside and is left out. */
function shownStatus(status: unknown): string {
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? ` (${status})` : "";
}

function byMessage(lines: readonly OutputLine[]): ReadonlyMap<string, Message> {
  const messages = new Map<string, OutputLine[]>();
  for (const line of lines) {
    if (line.type === "error" || line.type === "background_wait") continue;
    const id = line.type === "retry" ? line.messageID : line.part.messageID;
    const message = messages.get(id);
    if (message === undefined) messages.set(id, [line]);
    else message.push(line);
  }
  return messages;
}

const finishReasons = (message: Message) => message.flatMap((line) => (line.type === "step_finish" ? [line.part.reason] : []));
const textOf = (message: Message) => message.flatMap((line) => (line.type === "text" ? [line.part.text] : [])).join("");

/** Whether the message ended exactly once, for the reason given. */
function endedOnceWith(message: Message, reason: string): boolean {
  const reasons = finishReasons(message);
  return reasons.length === 1 && reasons[0] === reason;
}

const isFinished = (message: Message) => endedOnceWith(message, "stop");
const wasCut = (message: Message) => finishReasons(message).some((reason) => CUT_REASONS.has(reason));

/**
 * Whether a message beside the answer's holds text that is not what the model
 * said between its tool calls. After a connection broke in the middle of a
 * text OpenCode asks again in a new message, with the first text in the
 * conversation, so the second may be only the rest.
 */
const hasLooseText = (message: Message) => !isBlank(textOf(message)) && !endedOnceWith(message, "tool-calls");

/** Whether the answer's message holds a tool call, a text after its end, or another try after a text or after its end. */
function isMixed(answer: Message): boolean {
  const end = answer.findIndex((line) => line.type === "step_finish");
  const firstText = answer.findIndex((line) => line.type === "text");
  return answer.some((line, at) =>
    line.type === "tool_use" ||
    (line.type === "text" && at > end) ||
    (line.type === "retry" && (at > end || (firstText !== -1 && at > firstText))));
}
