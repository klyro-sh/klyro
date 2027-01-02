import type { Command } from "commander";
import { type ContextDeps, outgoingCheck } from "../context.js";
import { Refusal } from "../refusal.js";
import { foundText } from "../secret-store/outgoing.js";
import { safeText } from "../text.js";

/**
 * The texts sessions hand to Klyro's commands (SPEC "Redaction and leak
 * detection"). Klyro keeps them, or types them into another session, so one
 * that holds a stored secret is refused before the command does anything. This
 * file registers no command: `buildProgram` in cli.ts asks it before each one.
 */

/** The commands whose arguments and options are checked before they run. */
export const CHECKED_COMMANDS: readonly string[] = [
  "friction add",
  "friction handle",
  "finding add",
  "finding dismiss",
  "remember",
  "forget",
  "worker ask",
  "worker need-secret",
  "decision ask-again",
  "decision ask-finding",
  "decision withdraw",
  "overlaps accept",
  "track name",
  "ticket status",
  "config set",
  "session start",
  "session send",
];

const IN_FILE = "its text is in a file, which the command itself checks";
const ON_ITS_WAY = "its text goes to GitHub or Linear, and is checked on its way there";
const NO_TEXT = "it takes no free text";
const OWNER = "only the owner runs it";

/** The other commands that change something or that a worker runs, and why their words are not checked. */
export const UNCHECKED_COMMANDS: Readonly<Record<string, string>> = {
  "decision post": IN_FILE,
  "ticket close": IN_FILE,
  "ticket add": ON_ITS_WAY,
  "ticket issue": ON_ITS_WAY,
  "brief write": ON_ITS_WAY,
  "check report": ON_ITS_WAY,
  "worker report": ON_ITS_WAY,
  "worker follow-up": ON_ITS_WAY,
  "track add": NO_TEXT,
  "track remove": NO_TEXT,
  "track set": NO_TEXT,
  "ticket block": NO_TEXT,
  "ticket priority": NO_TEXT,
  "ticket approve-merge": NO_TEXT,
  "session stop": NO_TEXT,
  "session choose": NO_TEXT,
  "session restore": NO_TEXT,
  "decision acted": NO_TEXT,
  "finding take": NO_TEXT,
  "finding release": NO_TEXT,
  "finding promote": NO_TEXT,
  "repo-trust ask": NO_TEXT,
  "repo-trust revoke": NO_TEXT,
  "events ack": NO_TEXT,
  runner: NO_TEXT,
  clerk: NO_TEXT,
  "janitor run": NO_TEXT,
  update: NO_TEXT,
  triage: NO_TEXT,
  "triage follow": NO_TEXT,
  daily: NO_TEXT,
  install: NO_TEXT,
  uninstall: NO_TEXT,
  "worker push": NO_TEXT,
  "worker issue": NO_TEXT,
  "worker secrets": NO_TEXT,
  "worker run": NO_TEXT,
  "worker artifact": NO_TEXT,
  "worker wait-review": NO_TEXT,
  "worker waiting": NO_TEXT,
  "worker fetch": NO_TEXT,
  "decision answer": OWNER,
  "draft return": OWNER,
  "draft publish": OWNER,
  "draft settle": OWNER,
  "role set": OWNER,
  "role prompt": OWNER,
  "runtime sign-in": OWNER,
  "linear key set": OWNER,
  "linear key remove": OWNER,
  "linear connect": OWNER,
  "linear disconnect": OWNER,
  "push setup apple": OWNER,
  "push setup google": OWNER,
  "push remove apple": OWNER,
  "push remove google": OWNER,
  "push test": OWNER,
  "away on": OWNER,
  "away off": OWNER,
  "remote setup": OWNER,
  "remote off": OWNER,
  "remote enroll": OWNER,
  "remote keys remove": OWNER,
  "passkey remove": OWNER,
  "secret set": OWNER,
  "secret rm": OWNER,
  "secret rotate-key": OWNER,
  "secret misuse settle": OWNER,
  "env create": OWNER,
  "env rm": OWNER,
  "env bind": OWNER,
  "env unbind": OWNER,
  "identity code": OWNER,
  "identity reset": OWNER,
  "identity clients revoke": OWNER,
};

/** What was typed after a command's name. The words of one argument are joined by a space, as the commands join them. */
export function typedTexts(command: Command): unknown {
  const args = command.processedArgs.map((arg: unknown) => (Array.isArray(arg) ? arg.join(" ") : arg));
  return [args, command.opts()];
}

/** The line on standard error for a text that could not be checked. */
export function uncheckedLine(what: string, why: string): string {
  return `klyro: ${what} was not checked for stored secrets: ${safeText(why)}\n`;
}

/**
 * Refuses a text that holds a stored secret; call it before anything is done
 * with the text. A store that cannot be read stops nothing, since a worker
 * must still be able to ask its manager why nothing works: it leaves one line
 * on standard error.
 */
export async function checkSessionText(deps: ContextDeps, err: (text: string) => void, payload: unknown): Promise<void> {
  const looked = await outgoingCheck(deps).look(payload);
  if ("unread" in looked) err(uncheckedLine("the text", looked.unread));
  else if (looked.found.size > 0) throw new Refusal(foundText("Nothing was recorded or sent", looked.found));
}
