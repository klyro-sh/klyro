import type { AuthenticationResponseJSON, PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/server";
import type { Clock } from "../clock.js";
import { checkSignedApproval, type DraftApprovalContent, type PasskeyStore, type Signer } from "../decisions/passkey.js";
import type { Draft, DraftApproval } from "./model.js";
import { DraftError, type DraftStore, newestOf } from "./store.js";
import { draftDiff } from "./text.js";

/**
 * The owner's approval of one exact revision of a draft (SPEC "Approving a
 * draft"): signing it with the Mac's passkey, and telling at any later moment
 * whether it still counts.
 */

export interface StandingDeps {
  readonly store: DraftStore;
  /** The Mac's passkey, read from `passkey.json` alone. */
  readonly passkeys: PasskeyStore;
}

export interface ApprovalDeps extends StandingDeps {
  /** The localhost page's; a Tailscale page's refuses. */
  readonly signer: Signer;
  readonly clock: Clock;
}

export type ApprovalStanding = { readonly counts: true; readonly approval: DraftApproval } | { readonly counts: false; readonly why: string };

/**
 * Whether the newest revision is approved now. Everything is checked at every
 * call and nothing is stored: the state, that the last approval names the
 * newest revision, that revision's file, and the signature. Throws only when a
 * file of the draft cannot be read or is damaged.
 */
export async function approvalStanding(id: string, deps: StandingDeps): Promise<ApprovalStanding> {
  const draft = await deps.store.get(id);
  // Refuses a file that no longer has the hash its entry names. In any other state nothing counts, whatever the file holds.
  if (draft.state === "approved") await deps.store.revision(id, newestOf(draft).number);
  return standingOf(draft, deps.passkeys);
}

/** The standing from `draft.json` and the signature. The caller has read the newest revision, which checks its file. */
async function standingOf(draft: Draft, passkeys: PasskeyStore): Promise<ApprovalStanding> {
  const no = (why: string): ApprovalStanding => ({ counts: false, why });
  const newest = newestOf(draft);
  const approval = draft.approvals.at(-1);
  const newer = approval !== undefined && approval.revision < newest.number ? `revision ${newest.number} is newer than the approved revision ${approval.revision}` : undefined;
  if (draft.state !== "approved") return no(`draft ${draft.id} is ${draft.state}, not approved${newer === undefined ? "" : `: ${newer}`}`);
  if (approval === undefined) return no(`draft ${draft.id} has no approval on record`);
  if (newer !== undefined) return no(newer);
  if (approval.revision !== newest.number) return no(`the last approval names revision ${approval.revision}, and the newest is ${newest.number}`);
  if (approval.hash !== newest.hash) return no(`the last approval names another hash than revision ${newest.number} has`);
  const check = await checkSignedApproval({ draft: draft.id, ...approval }, passkeys);
  if (check.state === "signed") return { counts: true, approval };
  return no(`the approval does not verify: ${check.state === "invalid" ? check.why : "it is not signed"}`);
}

/** The draft, when its newest revision has this hash and may be approved now; otherwise an error that says why not. */
async function approvable(id: string, hash: string, deps: StandingDeps): Promise<Draft> {
  const draft = await deps.store.get(id);
  if (draft.state === "draft") throw new DraftError(`draft ${id} is not in review; ask for its review first, then approve it`);
  if (draft.state !== "in-review" && draft.state !== "approved") throw new DraftError(`draft ${id} is ${draft.state}, which is final; it cannot be approved`);
  const newest = newestOf(draft);
  if (hash !== newest.hash) throw new DraftError(`that is not the newest revision of draft ${id}, which is ${newest.number}; read that one and approve it`);
  await deps.store.revision(id, newest.number);
  if ((await standingOf(draft, deps.passkeys)).counts) throw new DraftError(`revision ${newest.number} of draft ${id} is approved already, and the approval counts; there is nothing to sign`);
  return draft;
}

/** The passkey options to approve the newest revision, which must have this hash, and the exact content they sign. */
export async function approvalOptions(
  id: string,
  { hash }: { readonly hash: string },
  deps: ApprovalDeps,
): Promise<{ options: PublicKeyCredentialRequestOptionsJSON; content: DraftApprovalContent }> {
  const draft = await approvable(id, hash, deps);
  const content: DraftApprovalContent = { draft: id, revision: newestOf(draft).number, hash, at: new Date(deps.clock.now()).toISOString() };
  return { options: await deps.signer.draftApprovalOptions(content, draft.returns.length), content };
}

/** Approves the revision `content` names, once the owner's passkey signed exactly that content. */
export async function approveDraft(content: DraftApprovalContent, assertion: AuthenticationResponseJSON, deps: ApprovalDeps): Promise<Draft> {
  const { draft: id, revision, hash, at } = content;
  const seen = await approvable(id, hash, deps);
  // Outside the store's lock: the store checks under it that the draft is still as it was seen here.
  const signature = await deps.signer.verifyDraftApproval({ draft: id, revision, hash, at }, assertion, seen.returns.length);
  return deps.store.approve(id, { approval: { revision, hash, at, signature }, seen: { state: seen.state, approvals: seen.approvals.length, returns: seen.returns.length } });
}

/** What changed since the last approval on record, whether or not it still counts; undefined when nothing was ever approved. */
export async function changesSinceApproval(id: string, { store }: Pick<StandingDeps, "store">): Promise<{ approval: DraftApproval; lines: string[] } | undefined> {
  const draft = await store.get(id);
  const approval = draft.approvals.at(-1);
  if (approval === undefined) return undefined;
  const approved = await store.revision(id, approval.revision);
  if (approved.hash !== approval.hash) throw new DraftError(`the last approval of draft ${id} names another hash than revision ${approval.revision} has, so Klyro cannot say what changed since`);
  const newest = await store.revision(id, newestOf(draft).number);
  return { approval, lines: draftDiff(approved.content, newest.content) };
}
