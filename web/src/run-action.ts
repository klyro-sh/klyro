import type { ActionRequest, ActionResult, AwayResult } from "../../src/web/shared-actions";
import { api, ApiError } from "./api";
import { signWithPasskey } from "./passkey";
import { signChange } from "./signed-config";

/** Approves a merge, signed when the Mac has a passkey. Every error says whether something can have been approved. */
async function approveMerge(issue: string, remote: boolean, passkey: boolean): Promise<ActionResult> {
  let assertion: unknown;
  try {
    if (passkey) assertion = await signChange({ kind: "approve-merge", issue }, remote);
  } catch (e) {
    throw new Error(nothingApproved(e), { cause: e });
  }
  try {
    return await api("/api/tickets/approve-merge", { issue, ...(assertion !== undefined ? { assertion } : {}) });
  } catch (e) {
    // A refusal approved nothing. A lost answer or a server error may have come after the approval was saved.
    if (e instanceof ApiError && e.status < 500) throw new Error(nothingApproved(e), { cause: e });
    throw new Error(`It is not clear whether the merge was approved: ${(e as Error).message}`, { cause: e });
  }
}

/** Why an approval did not go through. */
export function nothingApproved(error: unknown): string {
  return `Nothing was approved: ${(error as Error).message}`;
}

/**
 * The route and body each action sends; the server answers with the command it ran.
 * `passkey` is whether the Mac has one (`macPasskey`); only approving a merge goes by it.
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
      return approveMerge(request.issue, remote, passkey);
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
