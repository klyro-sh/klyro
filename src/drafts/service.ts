import type { AuthenticationResponseJSON, PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/server";
import type { Clock } from "../clock.js";
import type { KlyroConfig } from "../config.js";
import type { DraftApprovalContent, PasskeyStore, Signer } from "../decisions/passkey.js";
import type { Runner } from "../exec.js";
import { approvalOptions, approvalStanding, approveDraft, changesSinceApproval } from "./approval.js";
import { type CheckResult, checkRevision } from "./check.js";
import type { Draft, DraftAuthor, DraftContent, DraftPublishing, DraftState } from "./model.js";
import { audienceOf, type PublishAudience, publishAudience, publishDraft, type PublishOptions, type PublishPlan, publishPlan, type PublishServices } from "./publish.js";
import { DraftError, type DraftStore, newestOf, type SectionEdit, type SectionEdits } from "./store.js";

export interface DraftsServiceDeps {
  readonly store: DraftStore;
  /** The Mac's passkey, which a stored approval is checked with. */
  readonly passkeys: PasskeyStore;
  readonly clock: Clock;
  readonly run: Runner;
  /** Klyro's state folder, where gitleaks gets its empty folder. */
  readonly stateDir: string;
  /** `providers` of the config, read at each check. */
  readonly providers: () => Promise<KlyroConfig["providers"]>;
  readonly publishing: PublishServices;
}

/** The last approval of a draft, as it stands now. */
export interface DraftApprovalView {
  readonly revision: number;
  readonly hash: string;
  readonly at: string;
  readonly counts: boolean;
  /** Why it does not count; absent when it does. */
  readonly why?: string;
  /** The lines that changed since it, escaped; absent when Klyro could not compute them. */
  readonly changes?: readonly string[];
}

/** One draft with its newest revision. Its texts are exactly as stored, and untrusted. */
export interface DraftView {
  readonly id: string;
  readonly state: DraftState;
  readonly stateAt: string;
  readonly revision: { readonly number: number; readonly hash: string; readonly at: string; readonly author: DraftAuthor; readonly summary: string; readonly content: DraftContent };
  /** Absent when nothing was ever approved. */
  readonly approval?: DraftApprovalView;
}

/** The draft was changed, but the answer about it could not be read: never a refusal, which would say that nothing changed. */
export class DraftAnswerError extends Error {
  constructor(id: string, done: string, cause: unknown) {
    super(`draft ${id} was ${done}, but Klyro could not read it again: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "DraftAnswerError";
  }
}

const OWNER: DraftAuthor = { kind: "owner" };
/** How often one view is read before Klyro gives up on a draft that keeps changing. */
const VIEW_READS = 3;

/**
 * What the owner does with a draft (SPEC "Approving a draft" and "Publishing a
 * draft"), for the web app's routes and `klyro draft` alike. The rules are the
 * library's, in `approval.ts`, `check.ts`, `publish.ts` and `store.ts`; no
 * model is called.
 */
export class DraftsService {
  /** The checks that run now, by draft and revision hash. */
  private readonly checking = new Map<string, Promise<CheckResult>>();

  constructor(private readonly deps: DraftsServiceDeps) {}

  /** The draft at one moment: read again when it changed between two of the reads. */
  async view(id: string): Promise<DraftView> {
    const { store } = this.deps;
    for (let read = 0; read < VIEW_READS; read += 1) {
      const before = await store.get(id);
      const view = await this.read(before);
      if (sameMoment(before, await store.get(id))) return view;
    }
    throw new DraftError(`draft ${id} kept changing while Klyro read it; try again`);
  }

  /** Checks the newest revision. Requests for one revision at the same time share one run; nothing is kept after it. */
  async checks(id: string): Promise<CheckResult> {
    const revision = await this.deps.store.revision(id);
    const key = `${id} ${revision.hash}`;
    const running = this.checking.get(key);
    if (running !== undefined) return running;
    const run = this.deps
      .providers()
      .then((providers) => checkRevision(revision, { run: this.deps.run, stateDir: this.deps.stateDir, providers }))
      .finally(() => this.checking.delete(key));
    this.checking.set(key, run);
    return run;
  }

  /** The passkey options to approve the newest revision, which must have this hash. `signer` is the asking page's own. */
  approvalOptions(id: string, hash: string, signer: Signer): Promise<{ options: PublicKeyCredentialRequestOptionsJSON; content: DraftApprovalContent }> {
    return approvalOptions(id, { hash }, { ...this.deps, signer });
  }

  /** Approves the revision `content` names, once the owner's passkey signed exactly that content. */
  async approve(content: DraftApprovalContent, assertion: AuthenticationResponseJSON, signer: Signer): Promise<DraftView> {
    await approveDraft(content, assertion, { ...this.deps, signer });
    return this.viewAfter(content.draft, "approved");
  }

  /** Sends back the revision that has this number and hash, which must be the newest. */
  async sendBack(id: string, input: { readonly revision: number; readonly hash: string; readonly reason: string }): Promise<DraftView> {
    await this.writeReturn(await this.deps.store.get(id), input);
    return this.viewAfter(id, "sent back");
  }

  /** Sends back the newest revision, and gives its number. */
  async sendBackNewest(id: string, reason: string): Promise<number> {
    const draft = await this.deps.store.get(id);
    const { number: revision, hash } = newestOf(draft);
    await this.writeReturn(draft, { revision, hash, reason });
    return revision;
  }

  /**
   * Publishes the approved revision as a track, or goes on where an earlier run
   * stopped, and gives the finished record. The caller makes sure that the
   * owner asks. A run that stops throws a `PublishStoppedError`.
   */
  publish(id: string, options: PublishOptions = {}): Promise<DraftPublishing> {
    return publishDraft(id, options, this.deps);
  }

  /** What publishing opens and links, and which steps are done. It reads only, and calls no tracker. */
  publishPlan(id: string, options: Pick<PublishOptions, "parentRepo"> = {}): Promise<PublishPlan> {
    return publishPlan(id, options, this.deps);
  }

  /** Where the issues that are still to open go, and who can read them. It calls no tracker. */
  publishAudience(id: string, options: Pick<PublishOptions, "parentRepo"> = {}): Promise<PublishAudience> {
    return publishAudience(id, options, this.deps);
  }

  /** The plan and its audience, from one read of the draft. */
  async publishPreview(id: string, options: Pick<PublishOptions, "parentRepo"> = {}): Promise<{ readonly plan: PublishPlan; readonly audience: PublishAudience }> {
    const plan = await this.publishPlan(id, options);
    return { plan, audience: await audienceOf(plan, this.deps) };
  }

  /** The edits of approved sections with the owner's login that wait for the owner. */
  openEdits(): Promise<SectionEdits> {
    return this.deps.store.openEdits();
  }

  /** Settles one of them. The caller makes sure that the owner asks. It approves nothing. */
  settleEdit(id: string, number: number): Promise<{ readonly edit: SectionEdit; readonly settled: boolean }> {
    return this.deps.store.settleEdit(id, number);
  }

  private async writeReturn(draft: Draft, { revision, hash, reason }: { readonly revision: number; readonly hash: string; readonly reason: string }): Promise<void> {
    const { store } = this.deps;
    const newest = newestOf(draft);
    // In any other state the store says so.
    if (draft.state === "in-review") {
      if (revision !== newest.number) throw new DraftError(`that is not the newest revision of draft ${draft.id}, which is ${newest.number}; read that one first`);
      // Refuses a damaged file now: after the write the answer could not show the revision.
      await store.revision(draft.id, newest.number);
    }
    await store.sendBack(draft.id, { by: OWNER, hash, reason });
  }

  private async viewAfter(id: string, done: string): Promise<DraftView> {
    try {
      return await this.view(id);
    } catch (error) {
      throw new DraftAnswerError(id, done, error);
    }
  }

  private async read(draft: Draft): Promise<DraftView> {
    const { id, state, stateAt } = draft;
    const { number, hash, at, author, summary, content } = await this.deps.store.revision(id, newestOf(draft).number);
    const approval = await this.approvalOf(draft);
    return { id, state, stateAt, revision: { number, hash, at, author, summary, content }, ...(approval !== undefined ? { approval } : {}) };
  }

  private async approvalOf(draft: Draft): Promise<DraftApprovalView | undefined> {
    const last = draft.approvals.at(-1);
    if (last === undefined) return undefined;
    const standing = await approvalStanding(draft.id, this.deps);
    const changes = await changesSinceApproval(draft.id, this.deps).catch((error: unknown) => {
      if (error instanceof DraftError) return undefined;
      throw error;
    });
    const { revision, hash, at } = last;
    return { revision, hash, at, counts: standing.counts, ...(standing.counts ? {} : { why: standing.why }), ...(changes !== undefined ? { changes: changes.lines } : {}) };
  }
}

/** Whether nothing a view shows changed from one read of `draft.json` to the other. */
function sameMoment(a: Draft, b: Draft): boolean {
  return a.state === b.state && newestOf(a).hash === newestOf(b).hash && a.approvals.length === b.approvals.length && a.returns.length === b.returns.length;
}
