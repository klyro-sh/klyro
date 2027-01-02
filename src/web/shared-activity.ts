import type { ActivityClient } from "./shared-admin.js";

/**
 * The words the Activity tab shows for a line's client and action. The
 * browser bundle uses this file, so it takes nothing from activity-log.ts or
 * activity.ts, not even a type: those bring Node's types with them.
 */
export const CLIENT_WORDS: Readonly<Record<ActivityClient, string>> = {
  "local-browser": "The page on Klyro's Mac",
  "remote-browser": "The page over Tailscale",
  mobile: "The mobile app",
  mcp: "An MCP client",
  cli: "A terminal",
};

/** What each recorded route of the web app did; test/activity-view.test.ts holds the keys equal to RECORDED_ROUTES. */
export const ACTION_WORDS: Readonly<Record<string, string>> = {
  postDecisionAnswer: "Answered a decision",
  postDecisionWithdraw: "Withdrew a decision",
  postDecisionBatchAnswer: "Answered several decisions",
  postSettings: "Changed a setting",
  postConfig: "Changed a config key",
  postRoleSet: "Changed a role's setting",
  postPrompt: "Changed a role's prompt",
  postTrackAdd: "Added a track",
  postTrackRemove: "Removed a track",
  postTrackName: "Named a track",
  postTicketStatus: "Set a ticket's status",
  postTicketClaim: "Claimed a ticket",
  postTicketApproveMerge: "Approved a merge",
  postTicketPriority: "Changed a ticket's priority",
  postSessionStart: "Started a session",
  postSessionStop: "Stopped a session",
  postSessionSend: "Sent a session a message",
  postSessionChoose: "Picked an option in a session",
  postFindingPromote: "Made a ticket of a finding",
  postFindingDismiss: "Dismissed a finding",
  postMisuseSettle: "Settled the misused secrets of a session",
  postMemoryForget: "Retired a fact",
  postMemoryRuling: "Made an owner ruling",
  postAdminAction: "Changed remote access",
  postDevices: "Confirmed or revoked a device or client, registered a signing key, or signed out everywhere",
  postHealthAction: "Ran a maintenance action",
  postOAuthAnswer: "Approved an OAuth client",
  postRunner: "Started ready tickets now",
  postClerk: "Checked and merged pull requests now",
  postPushPhone: "Registered its phone for push notifications",
  postPushPhoneRemove: "Removed its phone from push notifications",
  postAway: "Changed away mode",
  postUpdatesRun: "Started an update",
  postReleaseNotNow: "Put off the release reminder",
  postPasskeyReplace: "Started to replace the passkey",
  postRemoteEnroll: "Made a code to enroll a device",
  postEnvironmentSign: "Gave workers more in an environment",
  postEnvironmentChange: "Changed an environment",
  postEnvironmentValue: "Stored a secret's value",
  postLinearKey: "Changed the Linear API key",
  postLinearConnection: "Connected or disconnected Linear",
  postRuntimeSignIn: "Started a sign-in to an AI runtime",
  postCodeHostSignIn: "Started a sign-in to the code host",
  postDraftApprove: "Approved a draft",
  postDraftReturn: "Sent a draft back",
  postDraftChangeSettle: "Settled an edit of an approved section",
};

/** The words for an action of the web app; its own name for one this version does not know, which may be any text. */
export function actionWords(action: string): string {
  return (Object.hasOwn(ACTION_WORDS, action) ? ACTION_WORDS[action] : undefined) ?? action;
}
