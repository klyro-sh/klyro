import type { DraftAnswer } from "../../src/web/shared";
import { actionCommand, type ActionRequest, type ActionResult, type AwayResult } from "../../src/web/shared-actions";
import { api, ApiError, apiOrNoAnswer } from "./api";
import { signWithPasskey } from "./passkey";
import { visibleText } from "./visible-text";
import { type SignRequest, signChange } from "./signed-config";

/** What a signed action says when it did not go through: that nothing happened, or that the page cannot tell. */
export interface Failed {
  readonly nothing: string;
  readonly unclear: string;
}
export const NOT_APPROVED: Failed = { nothing: "Nothing was approved", unclear: "It is not clear whether the merge was approved" };
export const NOT_CONFIRMED: Failed = { nothing: "Nothing was confirmed", unclear: "It is not clear whether it was confirmed" };

export const DRAFT_NOT_APPROVED: Failed = { nothing: "Nothing was approved", unclear: "It is not clear whether the revision was approved" };
const NOT_SENT_BACK: Failed = { nothing: "The draft was not sent back", unclear: "It is not clear whether the draft was sent back" };

/** Whether an answer is one draft, whole enough to be Klyro's own. By hand, since the server's zod schema is not for the browser. */
export function isDraft(data: Partial<DraftAnswer>, id: string): data is DraftAnswer {
  return data.id === id && typeof data.state === "string" && typeof data.revision?.hash === "string" && Array.isArray(data.revision.content?.tickets);
}

/** What a request about a draft that failed says, the server's reason made visible: a refusal did nothing; after a lost answer or a server error nobody knows. */
export function draftFailure(failed: Failed, error: unknown): string {
  const refused = error instanceof ApiError && error.fromKlyro && error.status < 500;
  return `${refused ? failed.nothing : failed.unclear}: ${visibleText((error as Error).message)}`;
}

/** Sends an action, signed when the Mac has a passkey. Every error says whether it can have been done. */
async function signedAction<T>(what: SignRequest, send: (assertion: { assertion?: unknown }) => Promise<T>, failed: Failed, remote: boolean, passkey: boolean): Promise<T> {
  let assertion: unknown;
  try {
    if (passkey) assertion = await signChange(what, remote);
  } catch (e) {
    throw new Error(nothingDone(failed, e), { cause: e });
  }
  try {
    return await send(assertion !== undefined ? { assertion } : {});
  } catch (e) {
    // A refusal did nothing. A lost answer or a server error may have come after it was saved.
    if (e instanceof ApiError && e.status < 500) throw new Error(nothingDone(failed, e), { cause: e });
    throw new Error(`${failed.unclear}: ${(e as Error).message}`, { cause: e });
  }
}

/** Why a signed action did nothing. */
export function nothingDone(failed: Failed, error: unknown): string {
  return `${failed.nothing}: ${(error as Error).message}`;
}

/**
 * The route and body each action sends; the server answers with the command it ran, where there is one.
 * `passkey` is whether the Mac has one (`macPasskey`); only approving a merge and confirming a new device or client go by it.
 */
export async function runAction(request: ActionRequest, remote = false, passkey = false): Promise<ActionResult> {
  switch (request.kind) {
    case "track-add":
      return api("/api/tracks/add", { issue: request.issue });
    case "track-remove":
      return api("/api/tracks/remove", { issue: request.issue });
    case "track-name":
      return api("/api/tracks/name", { issue: request.issue, name: request.name });
    case "session-start":
      return api("/api/sessions/start", { role: request.role, issue: request.issue, ...(request.track !== undefined ? { track: request.track } : {}) });
    case "ticket-claim":
      return api("/api/tickets/claim", { issue: request.issue });
    case "session-stop":
      return api("/api/sessions/stop", { session: request.session, keepWorktree: request.keepWorktree, force: request.force });
    case "session-send":
      return api("/api/sessions/send", { session: request.session, text: request.text });
    case "session-choose":
      return api("/api/sessions/choose", { session: request.session, option: request.option });
    case "session-peek":
      return api("/api/sessions/peek", { session: request.session, lines: request.lines });
    case "ticket-status":
      return api("/api/tickets/status", { issue: request.issue, status: request.status });
    case "approve-merge":
      return signedAction({ kind: "approve-merge", issue: request.issue }, (assertion) => api("/api/tickets/approve-merge", { issue: request.issue, ...assertion }), NOT_APPROVED, remote, passkey);
    case "settle-notice": {
      const action = { id: "settle-notice", notice: request.notice } as const;
      await signedAction({ kind: "admin", action }, (assertion) => api("/api/admin/devices", { action, ...assertion }), NOT_CONFIRMED, remote, passkey);
      return { text: "Confirmed." };
    }
    case "ticket-priority": {
      // Over Tailscale, as away mode: signed by a remote passkey over exactly this ticket and value.
      const change = { issue: request.issue, on: request.on };
      const assertion = remote ? await signWithPasskey(await api("/api/sign/challenge", { action: { kind: "ticket-priority", ...change } })) : undefined;
      return api("/api/tickets/priority", { ...change, ...(assertion !== undefined ? { assertion } : {}) });
    }
    case "decision-withdraw":
      return api(`/api/decisions/${encodeURIComponent(request.id)}/withdraw`, { reason: request.reason });
    case "runner":
      return api("/api/jobs/runner", { peek: request.peek });
    case "clerk":
      return api("/api/jobs/clerk", { dryRun: request.dryRun });
    case "finding-promote":
      return api("/api/findings/promote", { id: request.id, track: request.track });
    case "finding-dismiss":
      return api("/api/findings/dismiss", { id: request.id, reason: request.reason });
    case "memory-forget":
      return api("/api/memory/forget", { repo: request.repo, id: request.id, reason: request.reason });
    case "track-pause": {
      const change = { kind: "switch", track: request.issue, name: "paused", value: String(request.paused) } as const;
      const assertion = remote ? await signWithPasskey(await api("/api/sign/challenge", { action: { kind: "settings", change } })) : undefined;
      const result = await api<{ command: string }>("/api/settings", { ...change, ...(assertion !== undefined ? { assertion } : {}) });
      return { command: result.command, text: request.paused ? `${request.issue} is paused: the runner claims none of its tickets.` : `${request.issue} runs again.` };
    }
    case "draft-return": {
      const { id, revision, hash, reason } = request;
      try {
        await apiOrNoAnswer<DraftAnswer>(`/api/drafts/${encodeURIComponent(id)}/return`, { revision, hash, reason }, (data) => isDraft(data, id));
      } catch (e) {
        throw new Error(draftFailure(NOT_SENT_BACK, e), { cause: e });
      }
      return { command: actionCommand(request), text: `Revision ${revision} was sent back.` };
    }
    case "session-attach":
      throw new Error("attaching runs in a terminal; use Open terminal on this page");
    case "away": {
      // Over Tailscale, away mode changes only with a remote passkey's signature over exactly this change.
      const assertion = remote ? await signWithPasskey(await api("/api/sign/challenge", { action: { kind: "away", on: request.on } })) : undefined;
      const result = await api<AwayResult>("/api/away", { on: request.on, ...(assertion !== undefined ? { assertion } : {}) });
      return { command: result.command, text: result.away.away ? "Away mode is on." : "Away mode is off." };
    }
  }
}
