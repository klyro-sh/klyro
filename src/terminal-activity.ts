import type { Command } from "commander";
import { idsThatFit, MAX_SUBJECT } from "./activity-log.js";
import { activityLog, type ContextDeps } from "./context.js";
import { DRAFT_ID, EDIT_NUMBER } from "./drafts/shared-rules.js";
import { parsePullRef, parseRepoName } from "./github/refs.js";
import { WORKER_SESSION } from "./egress/misuse.js";
import { inSession } from "./owner-only.js";
import { STARTED_ROLES } from "./runtimes/choices.js";
import { SECRET_NAME } from "./secret-store/store.js";
import { formatChangeRef, formatTicketRef, parseTicketRef } from "./refs.js";
import { safeText } from "./text.js";
import { errorAnswer } from "./web/server.js";

/**
 * Which of the owner's terminal commands leave a line in the activity log,
 * what each line names, and the one place that writes it (SPEC "Actor on
 * every record"). `buildProgram` in cli.ts is the only caller; no command
 * writes a line itself. cli.ts imports this statically: `klyro update`
 * replaces `dist/` while it runs, and its line is written after that.
 */

/** A command as it was typed: its names from the top, and what commander read. */
export interface TypedCommand {
  readonly action: string;
  readonly args: readonly unknown[];
  readonly options: Readonly<Record<string, unknown>>;
}

/** One word of a subject, as the line may hold it; undefined when it may not. */
interface Part {
  readonly text: string | undefined;
  /** A track, ticket, repo or the id of a draft that is published, or a role's name before one: read as what it is, so a failed command's line may hold it too. */
  readonly known: boolean;
}

interface RecordedCommand {
  /** What the command was done to; never a value, a message, a note or a reason. Throws on text that is no ref. */
  readonly subject?: (typed: TypedCommand) => readonly Part[];
  /** With any of these options the command changes nothing, or Klyro started it. */
  readonly unless?: readonly string[];
}

/** What an argument other than a ref or a repo must match to be in a line. */
const PLAIN = /^[A-Za-z0-9._:-]{1,200}$/;

const plain = (value: unknown): Part => ({ text: typeof value === "string" && PLAIN.test(value) ? value : undefined, known: false });
/** The ids of a list argument, once each: as many whole ones as fit in a subject beside `other`, then how many more. */
function plainIds(value: unknown, other?: Part): Part {
  const ids = [...new Set<unknown>(Array.isArray(value) ? value : [value])].map((id) => plain(id).text);
  const whole = ids.filter((id) => id !== undefined);
  return { text: whole.length === ids.length ? idsThatFit(whole, MAX_SUBJECT - (other?.text === undefined ? 0 : other.text.length + 1)) : undefined, known: false };
}
/** As Klyro writes a ref: what was typed may be a URL with anything in its query. */
const ref = (value: unknown): Part => ({ text: formatTicketRef(parseTicketRef(String(value))), known: true });
/** A pull request, by its short form or its link. */
const pullRef = (value: unknown): Part => ({ text: formatChangeRef(parsePullRef(String(value))), known: true });
const repo = (value: unknown): Part => ({ text: parseRepoName(String(value)), known: true });
const roleName = (value: unknown): Part => (STARTED_ROLES.some((role) => role === value) ? { text: String(value), known: true } : plain(value));

/** A session is named by its name or by its issue. */
function sessionOrIssue(value: unknown): Part {
  try {
    return ref(value);
  } catch {
    return plain(value);
  }
}

const NO_SUBJECT: RecordedCommand = {};
const onRef: RecordedCommand = { subject: ({ args }) => [ref(args[0])] };
const onRepo: RecordedCommand = { subject: ({ args }) => [repo(args[0])] };
const onPlain: RecordedCommand = { subject: ({ args }) => [plain(args[0])] };
/** A name of the secret store or of an environment. Anything else typed there may be the value. */
const storedName = (value: unknown): Part => ({ text: SECRET_NAME.test(String(value)) ? String(value) : undefined, known: false });
const onName: RecordedCommand = { subject: ({ args }) => [storedName(args[0])] };
/** What an environment is bound to: a track or a repo. */
function trackOrRepo(value: unknown): Part {
  try {
    return ref(value);
  } catch {
    return repo(value);
  }
}
const onSession: RecordedCommand = { subject: ({ args }) => [sessionOrIssue(args[0])] };
const ticketOption = ({ options }: TypedCommand): readonly Part[] => (options.ticket === undefined ? [] : [ref(options.ticket)]);

export const RECORDED_COMMANDS: Readonly<Record<string, RecordedCommand>> = {
  "track add": onRef,
  "track remove": onRef,
  "track name": onRef,
  "track set": { subject: ({ args }) => [ref(args[0]), plain(args[1])] },
  "ticket add": onRef,
  "ticket issue": NO_SUBJECT,
  "ticket close": onRef,
  "ticket block": { subject: ({ args, options }) => [ref(args[0]), ref(options.by)] },
  "ticket priority": onRef,
  "ticket status": onRef,
  "ticket approve-merge": onRef,
  "brief write": onRef,
  "session start": { subject: ({ args }) => [roleName(args[0]), ref(args[1])] },
  "session stop": onSession,
  "session send": onSession,
  "session choose": onSession,
  "session restore": { unless: ["dryRun"] },
  "decision answer": onPlain,
  "decision acted": onPlain,
  "decision ask-again": onPlain,
  "decision ask-finding": onRef,
  "decision withdraw": onPlain,
  "decision post": NO_SUBJECT,
  "config set": onPlain,
  "role set": { subject: ({ args }) => [plain(args[0]), plain(args[1])] },
  "role prompt": onPlain,
  "runtime sign-in": onPlain,
  "finding add": onRepo,
  "finding dismiss": { subject: ({ args }) => [plainIds(args[0])] },
  "finding take": {
    subject: ({ args }) => {
      const ticket = ref(args[0]);
      return [ticket, plainIds(args[1], ticket)];
    },
  },
  "finding release": onPlain,
  "finding promote": {
    subject: ({ args, options }) => {
      const track = ref(options.track);
      return [plainIds(args[0], track), track];
    },
  },
  remember: onRepo,
  forget: { subject: ({ args }) => [repo(args[0]), plain(args[1])] },
  "overlaps accept": { subject: ({ args }) => [ref(args[0]), ref(args[1])] },
  "linear key set": NO_SUBJECT,
  "linear key remove": NO_SUBJECT,
  // No subject: an argument may be the key.
  "linear connect": NO_SUBJECT,
  "linear disconnect": NO_SUBJECT,
  // No subject: an argument or an option may be the key.
  "push setup apple": NO_SUBJECT,
  "push setup google": NO_SUBJECT,
  "push remove apple": NO_SUBJECT,
  "push remove google": NO_SUBJECT,
  "push test": NO_SUBJECT,
  "repo-trust ask": onRepo,
  "repo-trust revoke": onRepo,
  "friction add": NO_SUBJECT,
  "friction handle": onPlain,
  "events ack": onRef,
  "check report": { subject: (typed) => (typed.options.change === undefined ? ticketOption(typed) : [pullRef(typed.options.change)]) },
  "away on": NO_SUBJECT,
  "away off": NO_SUBJECT,
  "remote setup": NO_SUBJECT,
  "remote off": NO_SUBJECT,
  "remote enroll": NO_SUBJECT,
  "remote keys remove": {
    subject: ({ args }) => {
      const id = plain(args[0]);
      return [{ ...id, text: id.text?.slice(0, 8) }];
    },
  },
  "passkey remove": NO_SUBJECT,
  "secret set": onName,
  "secret rm": onName,
  "secret rotate-key": NO_SUBJECT,
  // Anything typed there that is no session may be a value.
  "secret misuse settle": { subject: ({ args }) => [{ text: WORKER_SESSION.test(String(args[0])) ? String(args[0]) : undefined, known: false }] },
  "draft return": onPlain,
  // An id of another form may be anything typed there.
  "draft publish": { subject: ({ args }) => [{ text: DRAFT_ID.test(String(args[0])) ? String(args[0]) : undefined, known: true }], unless: ["dryRun"] },
  // Anything else typed there may be a secret.
  "draft settle": {
    subject: ({ args }) => [
      { text: DRAFT_ID.test(String(args[0])) ? String(args[0]) : undefined, known: true },
      { text: EDIT_NUMBER.test(String(args[1])) ? String(args[1]) : undefined, known: false },
    ],
  },
  "env create": onName,
  "env rm": {
    subject: ({ args, options }) =>
      options.command === undefined ? args.filter((arg) => arg !== undefined).map(storedName) : [storedName(args[0]), { text: "command", known: false }, storedName(options.command)],
  },
  "env bind": onRef,
  "env unbind": { subject: ({ args }) => [trackOrRepo(args[0])] },
  "identity code": NO_SUBJECT,
  "identity reset": NO_SUBJECT,
  "identity clients revoke": onPlain,
  runner: { subject: ticketOption, unless: ["peek", "scheduled"] },
  clerk: { unless: ["dryRun"] },
  "janitor run": { unless: ["dryRun"] },
  update: { unless: ["scheduled", "auto", "fromPage"] },
  triage: NO_SUBJECT,
  "triage follow": { subject: ({ args }) => [pullRef(args[0])] },
  daily: NO_SUBJECT,
  install: NO_SUBJECT,
  uninstall: NO_SUBJECT,
};

/** The groups whose commands all leave no line, a new one too: a session or its runtime runs them, never the owner. */
export const UNRECORDED_GROUPS: readonly string[] = ["worker", "hook"];

/** The other commands that leave no line. */
export const UNRECORDED_COMMANDS: readonly string[] = [
  // They only read or print.
  "doctor",
  "now",
  "config path",
  "config show",
  "config get",
  "config explain",
  "track list",
  "track show",
  "ticket show",
  "ticket text",
  "ticket signatures",
  "brief template",
  "brief show",
  "brief check",
  "brief hash",
  "session list",
  "session peek",
  "change view",
  "change checks",
  "change list",
  "change repo",
  "change threads",
  "change reviews",
  "change comments",
  "events show",
  "events wait",
  "decision show",
  "decision list",
  "decision wait",
  "decision verify",
  "draft approve",
  "draft changes",
  "inbox url",
  "passkey status",
  "away status",
  "friction list",
  "stats",
  "finding list",
  "recall",
  "overlaps",
  "janitor status",
  "role list",
  "role show",
  "runtime list",
  "remote status",
  "remote keys list",
  "identity clients",
  "repo-trust list",
  "secret",
  "secret list",
  "secret search",
  "secret misuse",
  "secret audit",
  "env",
  "env list",
  "env show",
  "linear key status",
  "linear teams",
  "push status",
  // They write a report or a copy only.
  "brief checkout",
  "snapshot",
  "scorecard",
  "memory-digest",
  "api openapi",
  "check scan",
  "prove",
  "verify",
  // For sessions only.
  "change open",
  "change edit",
  "change ready",
  "change rerun",
  "change comment",
  "change reply",
  "change resolve",
  "session compact",
  "helper",
  // A runtime or Klyro itself starts them.
  "session carry-on",
  "session resume-wait",
  "outside-commands",
  // It asks a model and changes nothing of Klyro's.
  "local-ask",
  // The servers and the terminal hand-over.
  "inbox serve",
  "egress serve",
  "mcp",
  "session attach",
];

/** What the command's line says it did, or undefined for a command that leaves none. */
export function terminalLine(typed: TypedCommand, ok: boolean): { readonly action: string; readonly subject?: string; readonly ok: boolean } | undefined {
  const { action, options } = typed;
  const command = Object.hasOwn(RECORDED_COMMANDS, action) ? RECORDED_COMMANDS[action] : undefined;
  if (command === undefined || command.unless?.some((option) => options[option] !== undefined) === true) return undefined;
  const subject = subjectOf(command, typed, ok);
  return { action, ...(subject !== undefined ? { subject } : {}), ok };
}

/** After a failure only what was read as a ref, a repo, a role or a published draft's id stays: a message or a token typed in the place of an id looks like one. */
function subjectOf(command: RecordedCommand, typed: TypedCommand, ok: boolean): string | undefined {
  try {
    const parts = (command.subject?.(typed) ?? []).filter((part) => ok || part.known);
    if (parts.length === 0 || parts.some((part) => part.text === undefined)) return undefined;
    return parts.map((part) => part.text).join(" ");
  } catch {
    return undefined;
  }
}

/** Whether a person is at the command: its standard input or its output is a terminal. A job, or a command the web app started, has neither. */
export function atTerminal(stdin: { readonly isTTY?: boolean }, stdout: { readonly isTTY?: boolean }): boolean {
  return stdin.isTTY === true || stdout.isTTY === true;
}

export interface TerminalActivityDeps extends Pick<ContextDeps, "env" | "paths" | "clock"> {
  /** Absent, no line is written. */
  readonly atTerminal?: () => boolean;
  /** Writes to standard error. */
  readonly err: (text: string) => void;
}

/** Records the commands of one program: what it is about to run, whether it failed, and its line once it ended. */
export class TerminalActivity {
  private typed: TypedCommand | undefined;
  private failed = false;

  constructor(private readonly deps: TerminalActivityDeps) {}

  /** Called right before a command's action, with its arguments read. */
  note(action: string, command: Command): void {
    if (inSession(this.deps.env) || this.deps.atTerminal?.() !== true) return;
    this.typed = { action, args: [...command.processedArgs], options: { ...command.opts() } };
  }

  /** The command marked its run as failed. */
  noteFailure(): void {
    this.failed = true;
  }

  /** The command found nothing to do: it leaves no line. */
  noteNothingDone(): void {
    this.typed = undefined;
  }

  /**
   * Runs `work`, which parses and runs one command, then writes its line. An
   * error the web app would answer below 500 is a refusal: nothing was
   * changed, so it leaves none. Nothing here changes the result or the error.
   */
  async run<T>(work: () => Promise<T>): Promise<T> {
    this.typed = undefined;
    this.failed = false;
    let result: T;
    try {
      result = await work();
    } catch (error) {
      if (this.failed || (errorAnswer(error)?.status ?? 500) >= 500) await this.write(false);
      throw error;
    }
    await this.write(!this.failed);
    return result;
  }

  private async write(ok: boolean): Promise<void> {
    const line = this.typed === undefined ? undefined : terminalLine(this.typed, ok);
    if (line === undefined) return;
    try {
      // The CLI checks no passkey.
      await activityLog(this.deps).append({ actor: { client: "cli", device: null }, signed: false, ...line });
    } catch (error) {
      this.deps.err(`klyro: the activity log has no line for this change: ${safeText((error as Error).message)}\n`);
    }
  }
}
