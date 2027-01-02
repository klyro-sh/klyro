import type { IncomingMessage } from "node:http";
import type { z } from "zod";
import { type ActivityLog, idsThatFit, MAX_SUBJECT } from "../activity-log.js";
import { noticeSignature } from "../decisions/passkey.js";
import type { IdentityStore } from "../identity/store.js";
import { targetOf } from "../environments/model.js";
import { formatTicketRef, parseTicketRef } from "../refs.js";
import type { RouteContext } from "./api.js";
import type { batchAnswerBody, oauthAnswerBody, promptBody, roleSetBody, settingsBody } from "./schemas.js";
import type { draftApproveBody, draftReturnBody, draftSettleBody } from "./schemas-drafts.js";
import type { clerkBody, findingDismissBody, findingPromoteBody, runnerBody, sessionStartBody, sessionStopBody, ticketIssueBody } from "./schemas-actions.js";
import type { adminActionBody, codeHostSignInBody, configSetBody, devicesBody, healthActionBody, linearConnectionBody, linearKeyBody, memoryForgetBody, runtimeSignInBody } from "./schemas-admin.js";
import type { environmentChangeBody, environmentSignBody, environmentValueBody } from "./schemas-environments.js";
import { findingIds } from "./shared-actions.js";
import { claimOf, type SignInConfig, type SignInPage, signInNeeded } from "./signin.js";

/**
 * Which of the web app's actions leave a line in the activity log, and what
 * each line names (SPEC "Actor on every record"). `dispatch` is the one caller
 * of `recorded`; no handler writes a line itself.
 */
type Input = Pick<RouteContext, "params" | "body">;

interface RecordedRoute {
  /** What the action was done to; never a value, a message, a note or a reason. */
  readonly subject?: (input: Input) => string | undefined;
  /** Absent, every request changes something. */
  readonly changes?: (body: unknown) => boolean;
}

/** As Klyro writes a ref: what was sent may be a URL with anything in its query. */
const ref = (issue: string): string => formatTicketRef(parseTicketRef(issue));

const decision: RecordedRoute = { subject: ({ params }) => params.id };
const issue: RecordedRoute = { subject: ({ body }) => ref((body as z.infer<typeof ticketIssueBody>).issue) };
const session: RecordedRoute = { subject: ({ body }) => (body as z.infer<typeof sessionStopBody>).session };
const fact: RecordedRoute = {
  subject: ({ body }) => {
    const { repo, id } = body as z.infer<typeof memoryForgetBody>;
    return `${repo} ${id}`;
  },
};

/** The names alone, a track or a repo as the store names it: never a host, header, prefix, variable, program or argument. */
function environmentSubject(change: z.infer<typeof environmentSignBody>["content"] | z.infer<typeof environmentChangeBody>["change"]): string {
  switch (change.kind) {
    case "secret":
    case "remove-secret":
      return `${change.kind} ${change.environment} ${change.secret}`;
    case "command":
    case "remove-command":
      return `${change.kind} ${change.environment} ${change.command}`;
    case "bind":
      return `bind ${change.target} ${targetOf(change.target, change.name).target} ${change.environment}`;
    case "unbind":
      return `unbind ${change.target} ${targetOf(change.target, change.name).target}`;
    case "bind-none":
      return `bind-none ${targetOf("track", change.track).target}`;
    default:
      return `${change.kind} ${change.environment}`;
  }
}

const draft: RecordedRoute = { subject: ({ params, body }) => `${params.id} revision ${(body as z.infer<typeof draftApproveBody> | z.infer<typeof draftReturnBody>).revision}` };

export const RECORDED_ROUTES: Readonly<Record<string, RecordedRoute>> = {
  postDecisionAnswer: decision,
  postDecisionWithdraw: decision,
  postDecisionBatchAnswer: { subject: ({ body }) => idsThatFit((body as z.infer<typeof batchAnswerBody>).entries.map((e) => e.id)) },
  postSettings: {
    subject: ({ body }) => {
      const change = body as z.infer<typeof settingsBody>;
      return change.kind === "config" ? change.key : `${ref(change.track)} ${change.name}`;
    },
  },
  postConfig: { subject: ({ body }) => (body as z.infer<typeof configSetBody>).key },
  postRoleSet: {
    subject: ({ body }) => {
      const { role, key } = body as z.infer<typeof roleSetBody>;
      return `${role} ${key}`;
    },
  },
  postPrompt: { subject: ({ body }) => (body as z.infer<typeof promptBody>).role },
  postTrackAdd: issue,
  postTrackRemove: issue,
  postTrackName: issue,
  postTicketStatus: issue,
  postTicketClaim: issue,
  postTicketApproveMerge: issue,
  postTicketPriority: issue,
  postSessionStart: {
    subject: ({ body }) => {
      const start = body as z.infer<typeof sessionStartBody>;
      return `${start.role} ${ref(start.issue)}`;
    },
  },
  postSessionStop: session,
  postSessionSend: session,
  postSessionChoose: session,
  postFindingPromote: {
    subject: ({ body }) => {
      const promote = body as z.infer<typeof findingPromoteBody>;
      const track = ref(promote.track);
      return `${idsThatFit(findingIds(promote), MAX_SUBJECT - track.length - 1)} ${track}`;
    },
  },
  postFindingDismiss: { subject: ({ body }) => idsThatFit(findingIds(body as z.infer<typeof findingDismissBody>)) },
  postMisuseSettle: session,
  postMemoryForget: fact,
  postMemoryRuling: fact,
  postAdminAction: {
    subject: ({ body }) => {
      const { action } = body as z.infer<typeof adminActionBody>;
      return action.id === "remote-key-remove" ? `${action.id} ${action.key.slice(0, 8)}` : action.id;
    },
  },
  postDevices: {
    subject: ({ body }) => {
      const { action } = body as z.infer<typeof devicesBody>;
      if (action.id === "device-revoke") return `${action.id} ${action.device}`;
      if (action.id === "settle-notice") return `${action.id} ${action.notice}`;
      return action.id === "client-revoke" || action.id === "device-key-add" ? `${action.id} ${action.client}` : action.id;
    },
  },
  postHealthAction: { subject: ({ body }) => (body as z.infer<typeof healthActionBody>).action },
  postOAuthAnswer: {
    changes: (body) => (body as z.infer<typeof oauthAnswerBody>).approve,
    subject: ({ body }) => new URLSearchParams((body as z.infer<typeof oauthAnswerBody>).query).get("client_id") ?? undefined,
  },
  postRunner: { changes: (body) => !(body as z.infer<typeof runnerBody>).peek },
  postClerk: { changes: (body) => !(body as z.infer<typeof clerkBody>).dryRun },
  postPushPhone: {},
  postPushPhoneRemove: {},
  postAway: {},
  postUpdatesRun: {},
  postReleaseNotNow: {},
  postPasskeyReplace: {},
  postRemoteEnroll: {},
  postEnvironmentSign: { subject: ({ body }) => environmentSubject((body as z.infer<typeof environmentSignBody>).content) },
  postEnvironmentChange: { subject: ({ body }) => environmentSubject((body as z.infer<typeof environmentChangeBody>).change) },
  postEnvironmentValue: { subject: ({ body }) => `value ${(body as z.infer<typeof environmentValueBody>).secret}` },
  postLinearKey: { subject: ({ body }) => (body as z.infer<typeof linearKeyBody>).action },
  postLinearConnection: { subject: ({ body }) => (body as z.infer<typeof linearConnectionBody>).action.id },
  postRuntimeSignIn: {
    subject: ({ body }) => {
      const { runtime, sessions } = body as z.infer<typeof runtimeSignInBody>;
      return `${runtime}${sessions ? " sessions" : ""}`;
    },
  },
  postCodeHostSignIn: { subject: ({ body }) => (body as z.infer<typeof codeHostSignInBody>).provider },
  postDraftApprove: draft,
  postDraftReturn: draft,
  postDraftChangeSettle: { subject: ({ params, body }) => `${params.id} ${(body as z.infer<typeof draftSettleBody>).number}` },
};

/** The POST routes that leave no line: they make a challenge, only read, or sign in and out. */
export const UNRECORDED_ROUTES: readonly string[] = [
  "postDecisionChallenge",
  "postDecisionBatchChallenge",
  "postPromptChallenge",
  "postSignChallenge",
  "postOAuthChallenge",
  "postMemoryForgetChallenge",
  "postMemoryRulingChallenge",
  "postAdminChallenge",
  "postLinearPlan",
  "postDraftApproveChallenge",
  "postEnvironmentChallenge",
  "postPasskeyOptions",
  "postSignInOptions",
  "postOAuthRequest",
  "postSessionPeek",
  "postUpdatesCheck",
  "postSignIn",
  "postSignOut",
  // A replacement is recorded at its signed step, postPasskeyReplace.
  "postPasskeyRegister",
];

/** What one listener records with: its sign-in page names the client and reads the device, but for the mobile app, which the request's context names. */
export interface Recording {
  /** Absent, no line is written. */
  readonly log: Pick<ActivityLog, "append"> | undefined;
  readonly page: SignInPage;
  readonly identity: Pick<IdentityStore, "live">;
  readonly signInConfig: SignInConfig;
  /** Klyro's own log. */
  readonly report: (line: string) => void;
}

/**
 * Runs a route's handler and, for a recorded action, writes its line before
 * the answer goes out. A request that `refused` says was turned down writes
 * none; any other error may come after the change was made, so it writes one
 * with `ok: false`. So does an answer whose own `ok` is false: in the answer
 * of a recorded route that field means the action failed, and nothing else
 * (test/activity-routes.test.ts lists the routes that answer with one).
 * Nothing here changes the action, its answer or its error.
 */
export async function recorded(recording: Recording, action: string, context: RouteContext, run: () => Promise<unknown>, refused: (error: unknown) => boolean): Promise<unknown> {
  const { log } = recording;
  const route = Object.hasOwn(RECORDED_ROUTES, action) ? RECORDED_ROUTES[action] : undefined;
  if (log === undefined || route === undefined || route.changes?.(context.body) === false) return run();
  // Before the handler: signing out everywhere, or revoking the caller's own device, ends its session.
  const actor = context.app !== undefined ? ({ client: "mobile", device: context.app.id } as const) : { client: recording.page.kind, device: await callersDevice(recording, context.req) };
  return noticeSignature(async (signed) => {
    const write = async (ok: boolean): Promise<void> => {
      try {
        const subject = subjectOf(route, context);
        await log.append({ actor, signed: signed(), action, ...(subject !== undefined ? { subject } : {}), ok });
      } catch (error) {
        recording.report(`The activity log has no line for one change made in the web app: ${(error as Error).message}`);
      }
    };
    let result: unknown;
    try {
      result = await run();
    } catch (error) {
      if (!refused(error)) await write(false);
      throw error;
    }
    await write((result as { readonly ok?: unknown } | null | undefined)?.ok !== false);
    return result;
  });
}

function subjectOf(route: RecordedRoute, input: Input): string | undefined {
  try {
    return route.subject?.(input);
  } catch {
    return undefined;
  }
}

/** The device of the request's live session, as the store has it; null while sign-in is off, or when nobody can say. */
async function callersDevice({ identity, page, signInConfig }: Recording, req: IncomingMessage): Promise<string | null> {
  try {
    if (!(await signInNeeded({ signInConfig }))) return null;
    const claim = claimOf(req, page);
    if (claim === undefined) return null;
    const [live] = await identity.live([claim]);
    return live?.device ?? null;
  } catch {
    return null;
  }
}
