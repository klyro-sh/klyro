import { MAX_REASON } from "../../src/drafts/shared-rules";
import { TICKET_STATUSES } from "../../src/web/shared";
import { blockersText } from "../../src/tickets/priority-text";
import { actionCommand, NOT_NOW_DAYS, terminalLink } from "../../src/web/shared-actions";
import type { ActionSpec } from "./action-dialog";
import { CopyButton } from "./copy-button";
import { NOT_APPROVED, NOT_CONFIRMED } from "./run-action";

/** Says how to answer a first start's trust prompt, with the way there. */
function TrustNote({ session }: { session: string }) {
  return (
    <div className="notice">
      <p>
        If this is the first session in its folder, Claude Code asks whether to trust the folder before it starts work.{" "}
        <a href={terminalLink(session)}>Open the terminal</a> to answer it.
      </p>
      <AttachLine session={session} />
    </div>
  );
}

/** The terminal command that reaches a session, to copy, for when the page's terminal is not at hand. */
function AttachLine({ session }: { session: string }) {
  const command = actionCommand({ kind: "session-attach", session });
  return (
    <p className="small">
      Or in a terminal: <code>{command}</code> <CopyButton text={command} label="Copy" />
    </p>
  );
}

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The dialogs behind each kind of button. */
export const specs = {
  peek: (session: string): ActionSpec => ({
    title: `The last lines of ${session}`,
    fields: [{ name: "lines", label: "Lines", type: "number", initial: 40, min: 1, max: 500 }],
    build: (v) => (typeof v.lines === "number" ? { kind: "session-peek", session, lines: v.lines } : undefined),
    runLabel: "Show",
    auto: true,
  }),
  send: (session: string): ActionSpec => ({
    title: `Send a message to ${session}`,
    text: "It is typed into the session and submitted, as if you typed it there.",
    fields: [{ name: "text", label: "Message", type: "textarea" }],
    build: (v) => (text(v.text) !== "" ? { kind: "session-send", session, text: text(v.text) } : undefined),
    runLabel: "Send",
  }),
  choose: (session: string): ActionSpec => ({
    title: `Choose an option in ${session}`,
    text: "Its screen now is below; pick the number its menu shows.",
    preview: { kind: "session-peek", session, lines: 30 },
    fields: [{ name: "option", label: "Option", type: "number", initial: 1, min: 1, max: 9 }],
    build: (v) => (typeof v.option === "number" && v.option >= 1 && v.option <= 9 ? { kind: "session-choose", session, option: v.option } : undefined),
    runLabel: "Choose",
  }),
  stop: (session: string, worker: boolean): ActionSpec => ({
    title: `Stop ${session}?`,
    text: worker
      ? "Ends the session. Its worktree is removed unless you keep it, or it has changes that are not committed."
      : "Ends the session.",
    fields: worker
      ? [
          { name: "keep", label: "Keep the worktree and branch for a later start", type: "checkbox" },
          { name: "force", label: "Remove the worktree even with uncommitted changes (they are lost)", type: "checkbox" },
        ]
      : [],
    build: (v) => ({ kind: "session-stop", session, keepWorktree: v.keep === true, force: v.keep !== true && v.force === true }),
    runLabel: "Stop session",
  }),
  start: (role: "manager" | "worker", issue: string, track?: string): ActionSpec => ({
    title: `Start the ${role} for ${issue}`,
    build: () => ({ kind: "session-start", role, issue, ...(track !== undefined ? { track } : {}) }),
    runLabel: `Start ${role}`,
    after: (r) => (r.session !== undefined ? <TrustNote session={r.session} /> : null),
  }),
  claim: (issue: string): ActionSpec => ({
    title: `Claim ${issue} and start its worker`,
    text: "The runner claims this one ticket now, with every check a run makes: a free working slot, the track not paused, the ticket startable and its brief reviewed.",
    build: () => ({ kind: "ticket-claim", issue }),
    runLabel: "Claim and start",
    after: (r) => (r.session !== undefined ? <TrustNote session={r.session} /> : null),
  }),
  approveMerge: (issue: string): ActionSpec => ({
    title: `Approve the merge of ${issue}?`,
    text: "The clerk merges its open PR at the current head on its next run, once it is green.",
    signed: { note: "Your passkey signs this approval.", failed: NOT_APPROVED },
    build: () => ({ kind: "approve-merge", issue }),
    runLabel: "Approve merge",
  }),
  settleNotice: (notice: string): ActionSpec => ({
    title: notice.startsWith("client:") ? "Confirm this client?" : "Confirm this device?",
    text: "The Inbox stops showing it. It gives no access and takes none away.",
    signed: { note: "Your passkey signs this.", failed: NOT_CONFIRMED },
    build: () => ({ kind: "settle-notice", notice }),
    runLabel: "It was me",
  }),
  releaseNotNow: (commit: string): ActionSpec => ({
    title: "Put off the release?",
    text: `The Inbox hides this for ${NOT_NOW_DAYS} days. A security fix that is merged brings it back earlier.`,
    build: () => ({ kind: "release-not-now", commit }),
    runLabel: "Not now",
  }),
  settleMisuse: (session: string, seen: string): ActionSpec => ({
    title: `Settle the misuses of ${session}?`,
    text: "The item goes away. Nothing changes for the worker, and a new misuse makes a new item. The command below, in a terminal, settles what the record holds when it runs, also what this item does not show.",
    build: () => ({ kind: "settle-misuse", session, seen }),
    runLabel: "Settle",
    rereads: true,
  }),
  settleSectionEdit: (draft: string, number: number, issue: string): ActionSpec => ({
    title: `Settle the edits of ${issue}?`,
    text: "The item goes away, and a later edit makes a new one. It approves nothing. If an edit was not yours, first stop the ticket's worker if one runs and put the approved text back on GitHub.",
    build: () => ({ kind: "settle-section-edit", draft, number }),
    runLabel: "Settle",
  }),
  priority: (issue: string, on: boolean, blockers: { readonly open: readonly string[]; readonly unread: number } = { open: [], unread: 0 }): ActionSpec => {
    const waits = blockersText(blockers.open, blockers.unread);
    return {
      title: on ? `Prioritize ${issue}?` : `Remove the priority of ${issue}?`,
      text: on
        ? `The runner claims it before other tickets, and while it has no brief its manager briefs it first.${waits !== undefined ? ` ${waits}` : ""}`
        : "It goes back to its place among the other tickets.",
      build: () => ({ kind: "ticket-priority", issue, on }),
      runLabel: on ? "Prioritize" : "Remove priority",
    };
  },
  hold: (issue: string): ActionSpec => ({
    title: `Put ${issue} on hold?`,
    text: "The runner does not claim it until its status is ready again.",
    build: () => ({ kind: "ticket-status", issue, status: "held" }),
    runLabel: "Put on hold",
  }),
  draftReturn: (id: string, revision: number, hash: string): ActionSpec => ({
    title: `Send revision ${revision} back?`,
    text: "The draft goes back to its author with your reason, and is not in review any more. The command below, in a terminal, sends back the revision that is the newest when it runs.",
    fields: [{ name: "reason", label: `Reason, at most ${MAX_REASON.toLocaleString("en-US")} characters`, type: "textarea" }],
    // Sent as typed: only whether it is blank is asked of the trimmed text.
    build: (v) => (typeof v.reason === "string" && text(v.reason) !== "" && v.reason.length <= MAX_REASON ? { kind: "draft-return", id, revision, hash, reason: v.reason } : undefined),
    runLabel: "Send back",
    keepsFields: true,
  }),
  setStatus: (issue: string, current?: string): ActionSpec => ({
    title: `Set the status of ${issue}`,
    text: "Ready needs a reviewed brief, as in the terminal.",
    // With no known status, nothing is picked: Run waits for a choice.
    fields: [{ name: "status", label: "Status", type: "select", options: current !== undefined ? TICKET_STATUSES : ["", ...TICKET_STATUSES], initial: current ?? "" }],
    build: (v) => (text(v.status) !== "" ? { kind: "ticket-status", issue, status: text(v.status) } : undefined),
    runLabel: "Set status",
  }),
};
