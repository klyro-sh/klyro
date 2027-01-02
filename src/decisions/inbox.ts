import type { EventBus } from "../events/bus.js";
import { ASK_FIRST_GATES, type DecidableAskFirst, type KlyroConfig, STRICT_TRIAGE_MERGE_RULES, type TriageMergeRules } from "../config.js";
import { decidedDetail, unsignedAnswerDetail } from "../gates.js";
import { Refusal } from "../refusal.js";
import { parseTicketRef, sameTicket, type TicketRef } from "../refs.js";
import type { GateSource, TrackEntry, TrackRegistry } from "../tracks/registry.js";
import type { DeviceKeyStore } from "../identity/device-keys.js";
import { ONE_SHOT_TIMEOUT_MS } from "../one-shot-ask.js";
import { type BlindPick, type Decision, digestOf, isClerkCloseQuestion, isClerkFindingQuestion, isMergeQuestion, isRepoTrustDecision, isSectionQuestion, isTriageQuestion, isTrustDecision, needsSignature, optionLabel, type PublicDecision, publicDecision, SECRET_ADDED, SECRET_REQUEST_PREFIX, TRIAGE_QUESTION_PREFIX, unactedSecretAnswer } from "./model.js";
import { SECTION_QUESTION_PREFIX } from "./section-question-id.js";
import { type AnswerAssertion, batchKindProblem, batchShapeProblem, checkSignedAnswer, MERGE_ANSWER, needsEnrolledPasskey, type PasskeyStore, type SignatureCheck, SignatureError, type Signer } from "./passkey.js";
import type { RemoteKeyStore } from "./remote-keys.js";
import { answerProblem, checkedPost, DecisionError, type DecisionStore, normalise } from "./store.js";

/** The record of a decision made without asking could not be read or written, so the owner must be asked. */
export class RecordFailedError extends Error {
  constructor(cause: unknown) {
    super(`the gate-skipped event could not be recorded: ${(cause as Error).message}`, { cause });
    this.name = "RecordFailedError";
  }
}

/** What the answer to a worker's request for a secret is checked with (src/sessions/need-secret.ts). */
export interface SecretRequestGate {
  /** What is missing before a worker of the ticket can get the secret at the host; empty when nothing is. Rejects when that cannot be read. */
  missing(wanted: { readonly track: TicketRef; readonly ticket: TicketRef; readonly secret: string; readonly host: string }): Promise<readonly string[]>;
  /** Whether a note holds a stored value, or could not be checked. */
  note(text: string): Promise<"clean" | "secret" | "unread">;
}

export interface InboxDeps {
  readonly store: DecisionStore;
  readonly passkeys: PasskeyStore;
  /** Passkeys registered over Tailscale; their signatures count too, each on its own origin. */
  readonly remoteKeys?: RemoteKeyStore;
  /** The mobile app's signing keys; a stored answer one of them signed counts too. */
  readonly appKeys?: Pick<DeviceKeyStore, "list">;
  readonly registry: Pick<TrackRegistry, "list">;
  /** Reads `selfImprovement.requireSignature` afresh, for the questions about the triage's pull requests. Without it, their answers count only signed. */
  readonly triageMergeRules?: () => Promise<TriageMergeRules>;
  readonly events: Pick<EventBus, "append" | "read">;
  /** Without it, a request for a secret can only be declined, without a note. */
  readonly secretRequests?: SecretRequestGate;
  /** Runs the second, blind pick on an important decision. */
  readonly blindPick: (decision: Decision) => Promise<BlindPick>;
  /** Where the owner answers, for messages. */
  readonly url: string;
  /** Milliseconds since the epoch. */
  readonly now: () => number;
}

export interface DecisionView {
  /** Without `rawPosted`: the view is what the CLI and the API print. */
  readonly decision: PublicDecision;
  /** Whether an answer must be signed with the owner's passkey to count. */
  readonly needsSignature: boolean;
  /** Whether an answer from a page must be signed now: wherever `needsSignature` is true, for a merge question once the Mac has a passkey, and in the view another device gets always for a question about a pull request of the triage. */
  readonly signOnPage: boolean;
  readonly signature: SignatureCheck;
  /** Answered, and signed when it must be: the asker may act on it. For a question about a pull request of the triage a signature that does not verify never counts, nor does an unsigned answer from another device, also where `needsSignature` is false. */
  readonly settled: boolean;
}

export interface BatchAnswerRequest {
  /** Each selected decision with the digest the owner saw. */
  readonly entries: readonly { id: string; digest: string }[];
  readonly chosen: string;
  readonly by: "page" | "remote";
  /** A signature over the batch challenge `signer` issued: a passkey's, or with a client the app's. */
  readonly assertion: AnswerAssertion;
}

export interface AnswerRequest {
  readonly chosen: string;
  readonly note?: string;
  readonly digest?: string;
  readonly by: "page" | "cli" | "remote";
  /** A signature over the challenge `signer` issued: a passkey's from a page, or with a client the app's. */
  readonly assertion?: AnswerAssertion;
}

/**
 * The decision inbox: posting, answering, and checking answers, for the
 * CLI, the page and the clerk alike.
 */
export class Inbox {
  constructor(private readonly deps: InboxDeps) {}

  get store(): DecisionStore {
    return this.deps.store;
  }

  /** The devices' passkeys, when remote signing is wired. */
  get remoteKeys(): RemoteKeyStore | undefined {
    return this.deps.remoteKeys;
  }

  /** The local passkey's record; the Tailscale page reads it so a remote key never takes its id. */
  get passkeys(): PasskeyStore {
    return this.deps.passkeys;
  }

  /** Where the owner answers. */
  get url(): string {
    return this.deps.url;
  }

  /**
   * Posts a decision; an important one then gets its blind pick, which can take a few minutes.
   * A "trust-folder" decision, and one whose id starts with `accept-` (a
   * result acceptance), `finding-` (a held review finding), `close-track-` (a finished track), `approve-section-` (a changed approved section) or `merge-triage-` (a pull
   * request of the triage, marked `triage`), or whose session is "clerk", such as the merge question, are posted only by Klyro's clerk (`clerk: true`), never by a session.
   * A request for a secret is posted only by `klyro worker need-secret` (`secretRequest: true`), and not by the clerk either.
   */
  async post(input: unknown, options: { fresh?: boolean; clerk?: boolean; secretRequest?: boolean } = {}): Promise<{ decision: Decision; created: boolean }> {
    if (options.clerk !== true) refuseClerkOnly(input);
    if (options.secretRequest !== true) refuseSecretRequest(input);
    const result = await this.deps.store.post(input, options.fresh !== undefined ? { fresh: options.fresh } : {});
    // Only the post that created it runs the pick; a repeated post leaves it alone.
    if (result.created && result.decision.blindPick?.state === "pending") {
      let pick: BlindPick;
      try {
        pick = await this.deps.blindPick(result.decision);
      } catch (error) {
        pick = { state: "failed", error: (error as Error).message };
      }
      return { decision: await this.deps.store.setBlindPick(result.decision.posted.id, pick), created: result.created };
    }
    return result;
  }

  /**
   * Records, instead of posting it, a decision its manager makes without
   * asking the owner (SPEC "Gates"): one `gate-skipped` event on its track,
   * once per session and content. It checks the decision as `post` does, but
   * writes no decision file and runs no blind pick. Throws a
   * `RecordFailedError` when the event log cannot be read or written.
   */
  async recordDecided(input: unknown, askFirst: DecidableAskFirst, session: string): Promise<{ recommended: string; recorded: "new" | "already" }> {
    refuseClerkOnly(input);
    refuseSecretRequest(input);
    const posted = normalise(checkedPost(input));
    const track = parseTicketRef(posted.track);
    const { recommended } = posted;
    const key = `gate-skipped:${askFirst}:${digestOf(input as Record<string, unknown>)}`;
    try {
      const events = await this.deps.events.read(track);
      if (events.some((e) => e.type === "gate-skipped" && e.session === session && e.detail.endsWith(`[${key}]`))) return { recommended, recorded: "already" };
      await this.deps.events.append(track, [
        {
          type: "gate-skipped",
          ...(posted.ticket !== undefined ? { ticket: posted.ticket } : {}),
          ...(posted.pr !== undefined ? { pr: posted.pr } : {}),
          session,
          detail: decidedDetail({ session, askFirst, question: posted.question, recommended, key }),
        },
      ]);
    } catch (error) {
      throw new RecordFailedError(error);
    }
    return { recommended, recorded: "new" };
  }

  async view(id: string): Promise<DecisionView> {
    return this.viewOf(await this.deps.store.get(id));
  }

  /** `by`: who gets the view, when it is another device (`"remote"`), whose answers are signed more often. */
  async viewOf(stored: Decision, by?: AnswerRequest["by"]): Promise<DecisionView> {
    return this.viewWith(stored, await this.deps.registry.list(), await this.macPasskeyFor([stored]), await this.triageSignedFor([stored]), by);
  }

  /** The views of several decisions, from one read of the tracks and the config's gates; `by` as in `viewOf`. */
  async viewsOf(stored: readonly Decision[], by?: AnswerRequest["by"]): Promise<DecisionView[]> {
    if (stored.length === 0) return [];
    const tracks = await this.deps.registry.list();
    const macPasskey = await this.macPasskeyFor(stored);
    const triageSigned = await this.triageSignedFor(stored);
    return Promise.all(stored.map((d) => this.viewWith(d, tracks, macPasskey, triageSigned, by)));
  }

  /**
   * Whether the Mac has a passkey, read only when one of these is a merge question. A `passkey.json` that is there
   * and cannot be read counts as one, so a broken file never lets a page's answer through unsigned.
   */
  private async macPasskeyFor(decisions: readonly Decision[]): Promise<boolean> {
    if (!decisions.some(isMergeQuestion)) return false;
    try {
      return (await this.deps.passkeys.read()) !== undefined;
    } catch {
      return true;
    }
  }

  /** `selfImprovement.requireSignature`, read only when one of these is about a pull request of the triage. */
  private async triageSignedFor(decisions: readonly Decision[]): Promise<boolean> {
    if (!decisions.some(isTriageQuestion)) return true;
    return ((await this.deps.triageMergeRules?.()) ?? STRICT_TRIAGE_MERGE_RULES).requireSignature;
  }

  private async viewWith(stored: Decision, tracks: readonly TrackEntry[], macPasskey: boolean, triageSigned: boolean, by: AnswerRequest["by"] | undefined): Promise<DecisionView> {
    // A pick still pending long after posting was cut off (its poster stopped); show it as failed.
    const decision: Decision =
      stored.blindPick?.state === "pending" && Date.parse(stored.postedAt) + ONE_SHOT_TIMEOUT_MS + 60_000 < this.deps.now()
        ? { ...stored, blindPick: { state: "failed", error: "the second pick was cut off before it finished" } }
        : stored;
    const required = signatureRequired(decision, tracks, triageSigned);
    const signature = await checkSignedAnswer(decision, this.deps.passkeys, this.deps.remoteKeys, this.deps.appKeys);
    const settled = decision.status === "answered" && (signature.state === "signed" || (!required && countsWithoutSignature(decision, signature)));
    return { decision: publicDecision(decision), needsSignature: required, signOnPage: required || signedFromAfar(decision, by) || (macPasskey && isMergeQuestion(decision)), signature, settled };
  }

  /** What an answer that must be signed and is not is told: why it must be, and where to sign it. */
  private unsigned(decision: Decision, by: AnswerRequest["by"], mergeOnPage: boolean, client: string | undefined): DecisionError {
    const { id, askFirst, ticket } = decision.posted;
    const why = mergeOnPage
      ? `${id} is a merge question`
      : isSectionQuestion(decision)
        ? `${id} asks about the changed approved section of ${ticket ?? "a ticket"}, and only a signed answer counts`
        : askFirst === undefined
          ? `${id} needs a signed answer`
          : `${id} asks before "${askFirst}"`;
    if (client !== undefined) return new DecisionError(`${why}; sign the answer in the app`);
    return new DecisionError(
      by === "remote" ? `${why}; sign the answer with a passkey registered for this page` : `${why}; answer it on the inbox page, where your passkey signs it: ${this.deps.url}`,
    );
  }

  /**
   * The rule on the answer to a request for a secret, wherever it comes from: "added" only once the secret is ready
   * and without a note, and no note that holds a stored value. No refusal repeats the note.
   */
  private async checkRequestAnswer(decision: Decision, { chosen, digest }: AnswerRequest, note: string): Promise<void> {
    const { posted } = decision;
    const { secretRequest: wanted, ticket } = posted;
    if (wanted === undefined || ticket === undefined) return;
    // First what refuses any answer, such as one to a decision that is settled: the store repeats it under its lock.
    answerProblem(decision, { chosen, digest });
    const gate = this.deps.secretRequests;
    if (chosen !== SECRET_ADDED) {
      if (note === "") return;
      const held = (await gate?.note(note)) ?? "unread";
      if (held === "unread") throw new DecisionError("the note could not be checked; answer without one");
      if (held === "secret") throw new DecisionError("the note holds a stored secret; answer without it");
      return;
    }
    if (note !== "") throw new DecisionError("this answer takes no note; never put a value here");
    const unknown = `Klyro cannot tell whether ${wanted.secret} is ready, so the decision stays open`;
    if (gate === undefined) throw new DecisionError(unknown);
    let missing: readonly string[];
    try {
      missing = await gate.missing({ track: parseTicketRef(posted.track), ticket: parseTicketRef(ticket), ...wanted });
    } catch (error) {
      // Any other error's text could hold anything.
      throw new DecisionError(error instanceof Refusal ? `${unknown}: ${error.message}` : unknown);
    }
    if (missing.length > 0) throw new DecisionError(`${wanted.secret} is not ready for ${wanted.host}, so the decision stays open: ${missing.join("; ")}`);
  }

  /**
   * Records the owner's answer. One that must be signed is refused without
   * a valid passkey signature, so from the terminal only unsigned answers
   * go through. From a page, an answer to a merge question is signed once the
   * Mac has a passkey, whatever the switches say, and one about a pull request
   * of the triage from another device always is. The track's manager hears of it, except of an answer about a
   * pull request of the triage, which is on no track: that one writes no event. `gateSkipped`: the answer
   * counts without a signature only because `requireSignature` is off, on
   * the track or in the config's `gates`, which leaves a `gate-skipped` event beside the answer's, or in
   * `selfImprovement` for a pull request of the triage.
   * `client`: the mobile app's OAuth client, whose access token the caller
   * checked, never a value from the request's body. Its own key then signs in
   * place of a passkey.
   */
  async answer(id: string, request: AnswerRequest, signer?: Signer, client?: string): Promise<{ view: DecisionView; told: boolean; gateSkipped: boolean }> {
    const decision = await this.deps.store.get(id);
    const note = request.note?.trim() ?? "";
    await this.checkRequestAnswer(decision, request, note);
    const tracks = await this.deps.registry.list();
    const required = signatureRequired(decision, tracks, await this.triageSignedFor([decision]));
    const remoteTriage = !required && signedFromAfar(decision, request.by);
    const mergeOnPage = remoteTriage || (request.by !== "cli" && isMergeQuestion(decision) && (await this.macPasskeyFor([decision])));
    let signature;
    if (required || mergeOnPage) {
      if (mergeOnPage && request.by === "remote" && client === undefined && signer !== undefined && !(await signer.registered())) throw new SignatureError(needsEnrolledPasskey(MERGE_ANSWER));
      if (request.assertion === undefined || signer === undefined) throw this.unsigned(decision, request.by, mergeOnPage, client);
      signature = await signer.verifyAnswer(decision, request.chosen, note, request.assertion, client);
    }
    const gateSkipped = signature === undefined && !required && needsSignature(decision, true);
    const answered = await this.deps.store.answer(id, {
      chosen: request.chosen,
      note,
      by: request.by,
      ...(request.digest !== undefined ? { digest: request.digest } : {}),
      ...(signature !== undefined ? { signature } : {}),
    });
    // No track, so no log and no manager to tell: `told` stays true, since nobody was missed.
    if (isTriageQuestion(answered)) return { view: await this.viewOf(answered, request.by), told: true, gateSkipped };
    const about = {
      ...(answered.posted.ticket !== undefined ? { ticket: answered.posted.ticket } : {}),
      ...(answered.posted.pr !== undefined ? { pr: answered.posted.pr } : {}),
    };
    let told = true;
    try {
      await this.deps.events.append(parseTicketRef(answered.posted.track), [
        {
          type: "decision-answered",
          ...about,
          detail: isTrustDecision(answered)
            ? trustAnsweredDetail(id, answered, request.chosen)
            : isRepoTrustDecision(answered)
              ? `${id}: the owner chose "${request.chosen}" (${optionLabel(answered, request.chosen)}) for the standing folder-trust approval of ${answered.posted.repoTrust?.repo ?? ""}. Klyro's clerk uses it; nothing to do.`
              : unactedSecretAnswer(answered)
                ? `${id}: the owner chose "${request.chosen}" (${optionLabel(answered, request.chosen)}). Klyro's clerk restarts the worker with the secret once it is idle; nothing to do. A held ticket or a paused track makes it wait.`
              : isClerkFindingQuestion(answered) || isClerkCloseQuestion(answered)
                ? `${id}: the owner chose "${request.chosen}" (${optionLabel(answered, request.chosen)}). Klyro's clerk acts on it; nothing to do.`
                : isSectionQuestion(answered)
                  ? `${id}: the owner chose "${request.chosen}" (${optionLabel(answered, request.chosen)}). Klyro's runner acts on it on its next run; nothing to do.`
                  : `${id}: the owner chose "${request.chosen}" (${optionLabel(answered, request.chosen)})${note !== "" ? `, noting: ${note}` : ""}${signature === undefined ? "" : client === undefined ? "; signed with the owner's passkey" : "; signed with the key of the owner's Klyro app"}. Read it with \`klyro decision show ${id}\`; mark it with \`klyro decision acted ${id} ${request.chosen}\` once done.`,
        },
        ...(gateSkipped ? [{ type: "gate-skipped" as const, ...about, detail: unsignedAnswerDetail(id, trackSignatureGate(decision, tracks).source) }] : []),
      ]);
    } catch {
      // The answer is saved; the asker still finds it with `klyro decision wait` or `show`.
      told = false;
    }
    return { view: await this.viewOf(answered, request.by), told, gateSkipped };
  }

  /**
   * Loads the decisions of a batch answer, as the challenge and the answer
   * routes both do: refuses a list that is empty, too long or names one
   * decision twice before reading any file, then any decision that is not a
   * trust decision or changed since the owner read it.
   */
  async batchDecisions(entries: readonly { id: string; digest: string }[]): Promise<Decision[]> {
    const shape = batchShapeProblem(entries.map((e) => e.id));
    if (shape !== undefined) throw new DecisionError(shape);
    const decisions: Decision[] = [];
    for (const entry of entries) decisions.push(await this.deps.store.get(entry.id));
    const kind = batchKindProblem(decisions);
    if (kind !== undefined) throw new DecisionError(kind);
    entries.forEach((entry, i) => {
      if (decisions[i]?.digest !== entry.digest) throw new DecisionError(`${entry.id} changed since you read it; reload it`);
    });
    return decisions;
  }

  /**
   * Records one signed answer for several trust decisions: all of them, or,
   * when a check fails, none. Each decision's manager hears of it. `client` as in `answer`.
   */
  async answerBatch(request: BatchAnswerRequest, signer: Signer, client?: string): Promise<{ views: DecisionView[]; told: boolean }> {
    const decisions = await this.batchDecisions(request.entries);
    const signature = await signer.verifyBatch(decisions, request.chosen, request.assertion, client);
    const answered = await this.deps.store.answerMany(request.entries, { chosen: request.chosen, by: request.by, signature });
    let told = true;
    for (const decision of answered) {
      const id = decision.posted.id;
      try {
        await this.deps.events.append(parseTicketRef(decision.posted.track), [
          {
            type: "decision-answered",
            ...(decision.posted.ticket !== undefined ? { ticket: decision.posted.ticket } : {}),
            ...(decision.posted.pr !== undefined ? { pr: decision.posted.pr } : {}),
            detail: trustAnsweredDetail(id, decision, request.chosen),
          },
        ]);
      } catch {
        // The answer is saved; the clerk finds it on its next run.
        told = false;
      }
    }
    return { views: await this.viewsOf(answered), told };
  }
}

/** Whether an answer is signed because another device gives it: about a pull request of the triage always, whatever `selfImprovement.requireSignature` says. */
function signedFromAfar(decision: Decision, by: AnswerRequest["by"] | undefined): boolean {
  return by === "remote" && isTriageQuestion(decision);
}

/**
 * Whether an answer to a decision that needs no signature counts as it is. About a pull request of the triage,
 * one from another device never does, and neither does one whose signature does not verify.
 */
function countsWithoutSignature(decision: Decision, signature: DecisionView["signature"]): boolean {
  if (!isTriageQuestion(decision)) return true;
  if (signedFromAfar(decision, decision.answer?.by)) return false;
  return signature.state === "unsigned";
}

/** Whether the answer needs a signature: `triageSigned` decides for a pull request of the triage, also when a track of the same ref is registered, and the track's switch for the rest. */
function signatureRequired(decision: Decision, tracks: readonly TrackEntry[], triageSigned: boolean): boolean {
  return needsSignature(decision, isTriageQuestion(decision) ? triageSigned : trackSignatureGate(decision, tracks).on);
}

/** `requireSignature` for the decision's track, and where its value comes from. */
function trackSignatureGate(decision: Decision, tracks: readonly TrackEntry[]): { on: boolean; source: GateSource } {
  const track = parseTicketRef(decision.posted.track);
  const entry = tracks.find((e) => sameTicket(e.ref, track));
  // Signing stays on unless the owner turned it off, and always on a track that is not registered.
  if (entry === undefined) return { on: true, source: "default" };
  return { on: entry.switches.requireSignature !== false, source: entry.gateSources.requireSignature };
}

/** Throws when a session posts what only Klyro's clerk may post. */
function refuseClerkOnly(input: unknown): void {
  if (isTrustInput(input)) {
    throw new DecisionError('only Klyro\'s clerk asks the owner to trust a folder; a session cannot post an "askFirst": "trust-folder" decision');
  }
  if (isRepoTrustInput(input)) {
    throw new DecisionError("only Klyro asks for a standing folder-trust approval (klyro repo-trust ask); a session cannot post one");
  }
  if (claimsReservedPrefix(input, "accept-")) {
    throw new DecisionError(`only Klyro's clerk asks the owner to accept a result; a session cannot post a decision whose id starts with "accept-"`);
  }
  if (claimsReservedPrefix(input, "finding-")) {
    throw new DecisionError(`only Klyro's clerk asks the owner about a held review finding; a session cannot post a decision whose id starts with "finding-"`);
  }
  if (claimsReservedPrefix(input, "close-track-")) {
    throw new DecisionError(`only Klyro's clerk asks the owner to close a finished track; a session cannot post a decision whose id starts with "close-track-"`);
  }
  if (claimsReservedPrefix(input, SECTION_QUESTION_PREFIX)) {
    throw new DecisionError(`only Klyro's runner asks the owner to approve a changed section; a session cannot post a decision whose id starts with "${SECTION_QUESTION_PREFIX}"`);
  }
  if (isTriageInput(input)) {
    throw new DecisionError(`only Klyro's clerk asks the owner to merge a pull request of the triage; a session cannot post a decision with "triage", or one whose id starts with "${TRIAGE_QUESTION_PREFIX}"`);
  }
  if (claimsClerkSession(input)) {
    throw new DecisionError('only Klyro\'s clerk posts as "clerk"; a session posts a decision under its own name');
  }
}

/** Throws when anyone but `klyro worker need-secret` posts a request for a secret, in any form. */
function refuseSecretRequest(input: unknown): void {
  const marked = input !== null && typeof input === "object" && (input as Record<string, unknown>).secretRequest !== undefined;
  if (marked || claimsReservedPrefix(input, SECRET_REQUEST_PREFIX)) {
    throw new DecisionError(`only \`klyro worker need-secret\` asks the owner for a secret; nobody else posts a decision with "secretRequest", or one whose id starts with "${SECRET_REQUEST_PREFIX}"`);
  }
}

/**
 * The "ask me first" item of a decision that the owner's gates let a manager
 * decide without asking, or undefined when it asks: only the items of
 * `ASK_FIRST_GATES` have a gate. Who posts it is checked by the caller.
 */
export function decidesWithoutAsking(input: unknown, gates: Pick<KlyroConfig["gates"], (typeof ASK_FIRST_GATES)[DecidableAskFirst]>): DecidableAskFirst | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const { askFirst } = input as Record<string, unknown>;
  if (typeof askFirst !== "string" || !Object.hasOwn(ASK_FIRST_GATES, askFirst)) return undefined;
  const item = askFirst as DecidableAskFirst;
  return gates[ASK_FIRST_GATES[item]] === "decide" ? item : undefined;
}

/** Whether input someone wants to post asks for folder trust, in any form. */
function isTrustInput(input: unknown): boolean {
  if (input === null || typeof input !== "object") return false;
  const value = input as Record<string, unknown>;
  return value.askFirst === "trust-folder" || value.trust !== undefined;
}

/** Whether input someone wants to post is a standing folder-trust approval, or claims its id prefix. */
function isRepoTrustInput(input: unknown): boolean {
  if (input === null || typeof input !== "object") return false;
  const value = input as Record<string, unknown>;
  return value.repoTrust !== undefined || (typeof value.id === "string" && value.id.trim().toLowerCase().startsWith("repo-trust-"));
}

/** Whether input someone wants to post carries the triage's mark, with any value, or claims its id prefix. */
function isTriageInput(input: unknown): boolean {
  if (input === null || typeof input !== "object") return false;
  return (input as Record<string, unknown>).triage !== undefined || claimsReservedPrefix(input, TRIAGE_QUESTION_PREFIX);
}

/** Whether a posted decision's id starts with `prefix`, a prefix Klyro keeps for itself, in any case. */
function claimsReservedPrefix(input: unknown, prefix: string): boolean {
  if (input === null || typeof input !== "object") return false;
  const id = (input as Record<string, unknown>).id;
  return typeof id === "string" && id.trim().toLowerCase().startsWith(prefix);
}

/** Whether input someone wants to post names the clerk as who asks. The schema trims the session, so this does too. */
function claimsClerkSession(input: unknown): boolean {
  if (input === null || typeof input !== "object") return false;
  const { session } = input as Record<string, unknown>;
  return typeof session === "string" && session.trim().toLowerCase() === "clerk";
}

/** The event text for an answered trust decision: the clerk acts on it, not the manager. */
function trustAnsweredDetail(id: string, decision: Decision, chosen: string): string {
  return `${id}: the owner chose "${chosen}" (${optionLabel(decision, chosen)}); Klyro's clerk acts on it; do nothing.`;
}
