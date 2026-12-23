/**
 * The owner's actions the web app runs, shared by the server and the page.
 * Like shared.ts, this file imports nothing, so the browser bundle can use it
 * as it is.
 */

/** What a Needs-you item or health check offers as a button. */
export const NEED_ACTIONS = ["open-terminal", "peek", "send", "choose", "stop", "start-worker", "start-manager", "approve-merge", "set-status"] as const;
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
  | { readonly kind: "decision-withdraw"; readonly id: string; readonly reason: string }
  | { readonly kind: "runner"; readonly peek: boolean }
  | { readonly kind: "clerk"; readonly dryRun: boolean }
  | { readonly kind: "away"; readonly on: boolean }
  | { readonly kind: "finding-promote"; readonly id: string; readonly track: string }
  | { readonly kind: "finding-dismiss"; readonly id: string; readonly reason: string }
  | { readonly kind: "memory-forget"; readonly repo: string; readonly id: string; readonly reason: string }
  /** Shown to copy, never run by the page: the terminal's way into a session. */
  | { readonly kind: "session-attach"; readonly session: string };

/** What an action route answers: the command it ran, what it says, and any lines it printed. */
export interface ActionResult {
  readonly command: string;
  readonly text: string;
  readonly lines?: readonly string[];
  /** A session's screen, for peek. */
  readonly screen?: string;
  /** The session a start made. */
  readonly session?: string;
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

/** Why a prioritized ticket does not start yet, naming its open blockers and counting those Klyro cannot read; undefined when it has none. */
export function blockersText(open: readonly string[], unread: number): string | undefined {
  if (open.length === 0) return unread > 0 ? `It cannot start: it has ${unread} blocker(s) Klyro cannot read.` : undefined;
  const more = unread > 0 ? ` It also has ${unread} blocker(s) Klyro cannot read.` : "";
  return `It cannot start before ${open.join(", ")} close.${more}`;
}

/** What `klyro ticket priority` and the page say after a ticket's priority was set. */
export function priorityText(issue: string, on: boolean, result: { readonly changed: boolean; readonly openBlockers: readonly string[]; readonly blockersUnread: number }): string {
  if (!on) return result.changed ? `${issue} is no longer prioritized.` : `${issue} was not prioritized.`;
  const said = result.changed ? `${issue} is prioritized.` : `${issue} was already prioritized.`;
  const waits = blockersText(result.openBlockers, result.blockersUnread);
  return waits === undefined ? said : `${said} ${waits}`;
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

/** The klyro command that does what an action does, as the owner would type it. */
export function actionCommand(request: ActionRequest): string {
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
      case "decision-withdraw":
        return ["decision", "withdraw", request.id, "--reason", request.reason];
      case "runner":
        return ["runner", ...(request.peek ? ["--peek"] : [])];
      case "clerk":
        return ["clerk", ...(request.dryRun ? ["--dry-run"] : [])];
      case "away":
        return ["away", request.on ? "on" : "off"];
      case "finding-promote":
        return ["finding", "promote", request.id, "--track", request.track];
      case "finding-dismiss":
        return ["finding", "dismiss", request.id, "--reason", request.reason];
      case "memory-forget":
        return ["forget", request.repo, request.id, "--reason", request.reason];
      case "session-attach":
        return ["session", "attach", request.session];
    }
  })();
  return ["klyro", ...words].map(quote).join(" ");
}
