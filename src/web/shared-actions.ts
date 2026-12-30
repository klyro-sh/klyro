/**
 * The owner's actions the web app runs, shared by the server and the page.
 * Like shared.ts, this file imports nothing, so the browser bundle can use it
 * as it is.
 */

/** How many days "Not now" hides the reminder that a release is due. */
export const NOT_NOW_DAYS = 7;

/** What a Needs-you item or health check offers as a button. */
export const NEED_ACTIONS = ["open-terminal", "peek", "send", "choose", "stop", "start-worker", "start-manager", "approve-merge", "set-status", "settle-notice", "release-not-now", "settle-misuse", "settle-section-edit"] as const;
export type NeedActionId = (typeof NEED_ACTIONS)[number];

/**
 * One button the server offers beside what it reports, in place of a command
 * to type: the page runs it through its own route. `open-terminal` opens the
 * Sessions page's terminal for `session`.
 */
export interface OwnerAction {
  readonly id: NeedActionId;
  readonly label: string;
  /** A session's name, for the session actions. */
  readonly session?: string;
  /** The session's role, for the session actions: a worker's stop can keep its worktree. */
  readonly role?: string;
  /** A ticket or track, `owner/repo#n`, for the others. */
  readonly issue?: string;
  /** The track a ticket belongs to, for start-worker. */
  readonly track?: string;
  /** The ticket's status now, for set-status, so the choice starts there. */
  readonly status?: string;
  /** The new device or client, `device:<id>` or `client:<id>`, for settle-notice. */
  readonly notice?: string;
  /** The commit the item was shown for, for release-not-now. */
  readonly commit?: string;
  /** What the item showed of a session's misused secrets, for settle-misuse: a text the server made, sent back as it is. */
  readonly seen?: string;
  /** The draft of a recorded edit of an approved section, for settle-section-edit. */
  readonly draft?: string;
  /** The number of that edit in its draft, for settle-section-edit. */
  readonly number?: number;
}

/** Every action the page runs, as the request it sends, so its command can be shown before and after. */
export type ActionRequest =
  | { readonly kind: "track-add"; readonly issue: string }
  | { readonly kind: "track-remove"; readonly issue: string }
  /** An empty name goes back to the one derived from the issue title. */
  | { readonly kind: "track-name"; readonly issue: string; readonly name: string }
  | { readonly kind: "track-pause"; readonly issue: string; readonly paused: boolean }
  | { readonly kind: "session-start"; readonly role: "manager" | "worker"; readonly issue: string; readonly track?: string }
  | { readonly kind: "ticket-claim"; readonly issue: string }
  | { readonly kind: "session-stop"; readonly session: string; readonly keepWorktree: boolean; readonly force: boolean }
  | { readonly kind: "session-send"; readonly session: string; readonly text: string }
  | { readonly kind: "session-choose"; readonly session: string; readonly option: number }
  | { readonly kind: "session-peek"; readonly session: string; readonly lines: number }
  | { readonly kind: "ticket-status"; readonly issue: string; readonly status: string }
  | { readonly kind: "approve-merge"; readonly issue: string }
  | { readonly kind: "ticket-priority"; readonly issue: string; readonly on: boolean }
  /** The owner says that a new device or client is theirs. No command does it. */
  | { readonly kind: "settle-notice"; readonly notice: string }
  /** Hides the release reminder for `NOT_NOW_DAYS`. No command does it. */
  | { readonly kind: "release-not-now"; readonly commit: string }
  /** Removes the misuses recorded of a session, unless there are some the item did not show. */
  | { readonly kind: "settle-misuse"; readonly session: string; readonly seen: string }
  /** Stops the Inbox showing a recorded edit of an approved section. It approves nothing. */
  | { readonly kind: "settle-section-edit"; readonly draft: string; readonly number: number }
  | { readonly kind: "decision-withdraw"; readonly id: string; readonly reason: string }
  | { readonly kind: "runner"; readonly peek: boolean }
  | { readonly kind: "clerk"; readonly dryRun: boolean }
  | { readonly kind: "away"; readonly on: boolean }
  | { readonly kind: "finding-promote"; readonly id: string; readonly others?: readonly string[]; readonly track: string }
  | { readonly kind: "finding-dismiss"; readonly id: string; readonly others?: readonly string[]; readonly reason: string }
  | { readonly kind: "memory-forget"; readonly repo: string; readonly id: string; readonly reason: string }
  /** The reason goes as typed. */
  | { readonly kind: "draft-return"; readonly id: string; readonly revision: number; readonly hash: string; readonly reason: string }
  /** Shown to copy, never run by the page: the terminal's way into a session. */
  | { readonly kind: "session-attach"; readonly session: string };

/** The actions a klyro command does too. */
export type CommandRequest = Exclude<ActionRequest, { readonly kind: "settle-notice" | "release-not-now" }>;

/** The most findings one ticket is made from: with 20, the body stays under GitHub's 65,536 characters. */
export const MAX_TICKET_FINDINGS = 20;
/** The most findings the page dismisses at once. */
export const MAX_DISMISSED_FINDINGS = 500;

/** The findings an action is about, each id once: `id` first, then the others as they came. */
export function findingIds({ id, others = [] }: { readonly id: string; readonly others?: readonly string[] | undefined }): string[] {
  return [...new Set([id, ...others])];
}

/** What an action did, as its dialog shows it: the command it ran, if there is one, what it says, and any lines it printed. */
export interface ActionResult {
  readonly command?: string;
  readonly text: string;
  readonly lines?: readonly string[];
  /** A session's screen, for peek. */
  readonly screen?: string;
  /** The session a start made. */
  readonly session?: string;
}

/** What an action route answers: it always names its command. */
export interface CommandResult extends ActionResult {
  readonly command: string;
}

/** Away mode as the header shows it. */
export interface AwayView {
  readonly away: boolean;
  /** "flag": the owner turned it on; "hours": inside the away hours and idle. */
  readonly why?: "flag" | "hours";
  readonly since?: string;
  readonly hours: { readonly start: string; readonly end: string } | null;
  readonly timeZone: string;
}

export interface AwayResult {
  readonly command: string;
  readonly away: AwayView;
}

/** The Sessions page's terminal for one session. */
export function terminalLink(session: string): string {
  return `/sessions?session=${encodeURIComponent(session)}`;
}

function quote(word: string): string {
  // A leading # starts a comment, and zsh expands a leading =.
  if (/^[A-Za-z0-9_./:@%+,-][A-Za-z0-9_./:#@%+=,-]*$/.test(word)) return word;
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** The klyro command that does what an action does, as the owner would type it; undefined where no command does. */
export function actionCommand(request: CommandRequest): string;
export function actionCommand(request: ActionRequest): string | undefined;
export function actionCommand(request: ActionRequest): string | undefined {
  if (request.kind === "settle-notice" || request.kind === "release-not-now") return undefined;
  const words = ((): string[] => {
    switch (request.kind) {
      case "track-add":
        return ["track", "add", request.issue];
      case "track-remove":
        return ["track", "remove", request.issue];
      case "track-name":
        return ["track", "name", request.issue, request.name];
      case "track-pause":
        return ["track", "set", request.issue, "paused", String(request.paused)];
      case "session-start":
        return ["session", "start", request.role, request.issue, ...(request.track !== undefined ? ["--track", request.track] : [])];
      case "ticket-claim":
        return ["runner", "--ticket", request.issue];
      case "session-stop":
        return ["session", "stop", request.session, ...(request.keepWorktree ? ["--keep-worktree"] : []), ...(request.force ? ["--force"] : [])];
      case "session-send":
        return ["session", "send", request.session, request.text];
      case "session-choose":
        return ["session", "choose", request.session, String(request.option)];
      case "session-peek":
        return ["session", "peek", request.session, "--lines", String(request.lines)];
      case "ticket-status":
        return ["ticket", "status", request.issue, request.status];
      case "approve-merge":
        return ["ticket", "approve-merge", request.issue];
      case "ticket-priority":
        return ["ticket", "priority", request.issue, request.on ? "on" : "off"];
      case "settle-misuse":
        return ["secret", "misuse", "settle", request.session];
      case "settle-section-edit":
        return ["draft", "settle", request.draft, String(request.number)];
      case "decision-withdraw":
        return ["decision", "withdraw", request.id, "--reason", request.reason];
      case "runner":
        return ["runner", ...(request.peek ? ["--peek"] : [])];
      case "clerk":
        return ["clerk", ...(request.dryRun ? ["--dry-run"] : [])];
      case "away":
        return ["away", request.on ? "on" : "off"];
      case "finding-promote":
        return ["finding", "promote", ...findingIds(request), "--track", request.track];
      case "finding-dismiss":
        return ["finding", "dismiss", ...findingIds(request), "--reason", request.reason];
      case "memory-forget":
        return ["forget", request.repo, request.id, "--reason", request.reason];
      case "draft-return":
        return ["draft", "return", request.id, "--reason", request.reason];
      case "session-attach":
        return ["session", "attach", request.session];
    }
  })();
  return ["klyro", ...words].map(quote).join(" ");
}
