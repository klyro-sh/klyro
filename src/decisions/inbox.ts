import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import type { EventBus } from "../events/bus.js";
import { unsignedAnswerDetail } from "../gates.js";
import { parseTicketRef, sameTicket } from "../refs.js";
import type { GateSource, TrackEntry, TrackRegistry } from "../tracks/registry.js";
import { BLIND_TIMEOUT_MS } from "./blind.js";
import { type BlindPick, type Decision, isClerkFindingQuestion, isRepoTrustDecision, isTrustDecision, needsSignature, optionLabel, type PublicDecision, publicDecision } from "./model.js";
import { batchKindProblem, batchShapeProblem, checkSignedAnswer, type PasskeyStore, type SignatureCheck, type Signer } from "./passkey.js";
import type { RemoteKeyStore } from "./remote-keys.js";
import { DecisionError, type DecisionStore } from "./store.js";

export interface InboxDeps {
  readonly store: DecisionStore;
  readonly passkeys: PasskeyStore;
  /** Passkeys registered over Tailscale; their signatures count too, each on its own origin. */
  readonly remoteKeys?: RemoteKeyStore;
  readonly registry: Pick<TrackRegistry, "list">;
  readonly events: Pick<EventBus, "append">;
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
  /** Whether an answer must be signed with the owner's passkey. */
  readonly needsSignature: boolean;
  readonly signature: SignatureCheck;
  /** Answered, and signed when it must be: the asker may act on it. */
  readonly settled: boolean;
}

export interface BatchAnswerRequest {
  /** Each selected decision with the digest the owner saw. */
  readonly entries: readonly { id: string; digest: string }[];
  readonly chosen: string;
  readonly by: "page" | "remote";
  /** A passkey assertion for the batch challenge `signer` issued. */
  readonly assertion: AuthenticationResponseJSON;
}

export interface AnswerRequest {
  readonly chosen: string;
  readonly note?: string;
  readonly digest?: string;
  readonly by: "page" | "cli" | "remote";
  /** A passkey assertion for the challenge `signer` issued; the page sends it. */
  readonly assertion?: AuthenticationResponseJSON;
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
   * result acceptance) or `finding-` (a held review finding), are posted only by Klyro's clerk (`clerk: true`),
   * never by a session.
   */
  async post(input: unknown, options: { fresh?: boolean; clerk?: boolean } = {}): Promise<{ decision: Decision; created: boolean }> {
    if (options.clerk !== true && isTrustInput(input)) {
      throw new DecisionError('only Klyro\'s clerk asks the owner to trust a folder; a session cannot post an "askFirst": "trust-folder" decision');
    }
    if (options.clerk !== true && isRepoTrustInput(input)) {
      throw new DecisionError("only Klyro asks for a standing folder-trust approval (klyro repo-trust ask); a session cannot post one");
    }
    if (options.clerk !== true && claimsReservedPrefix(input, "accept-")) {
      throw new DecisionError(`only Klyro's clerk asks the owner to accept a result; a session cannot post a decision whose id starts with "accept-"`);
    }
    if (options.clerk !== true && claimsReservedPrefix(input, "finding-")) {
      throw new DecisionError(`only Klyro's clerk asks the owner about a held review finding; a session cannot post a decision whose id starts with "finding-"`);
    }
    if (options.clerk !== true && claimsReservedPrefix(input, "stall-ready-")) {
      throw new DecisionError(`only Klyro's clerk asks whether to brief a short track; a session cannot post a decision whose id starts with "stall-ready-"`);
    }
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

  async view(id: string): Promise<DecisionView> {
    return this.viewOf(await this.deps.store.get(id));
  }

  async viewOf(stored: Decision): Promise<DecisionView> {
    return this.viewWith(stored, await this.deps.registry.list());
  }

  /** The views of several decisions, from one read of the tracks and the config's gates. */
  async viewsOf(stored: readonly Decision[]): Promise<DecisionView[]> {
    if (stored.length === 0) return [];
    const tracks = await this.deps.registry.list();
    return Promise.all(stored.map((d) => this.viewWith(d, tracks)));
  }

  private async viewWith(stored: Decision, tracks: readonly TrackEntry[]): Promise<DecisionView> {
    // A pick still pending long after posting was cut off (its poster stopped); show it as failed.
    const decision: Decision =
      stored.blindPick?.state === "pending" && Date.parse(stored.postedAt) + BLIND_TIMEOUT_MS + 60_000 < this.deps.now()
        ? { ...stored, blindPick: { state: "failed", error: "the second pick was cut off before it finished" } }
        : stored;
    const required = needsSignature(decision, signatureGate(decision, tracks).on);
    const signature = await checkSignedAnswer(decision, this.deps.passkeys, this.deps.remoteKeys);
    const settled = decision.status === "answered" && (!required || signature.state === "signed");
    return { decision: publicDecision(decision), needsSignature: required, signature, settled };
  }

  /**
   * Records the owner's answer. One that must be signed is refused without
   * a valid passkey signature, so from the terminal only unsigned answers
   * go through. The track's manager hears of it. `gateSkipped`: the answer
   * counts without a signature only because `requireSignature` is off, on
   * the track or in the config's `gates`, which leaves a `gate-skipped` event beside the answer's.
   */
  async answer(id: string, request: AnswerRequest, signer?: Signer): Promise<{ view: DecisionView; told: boolean; gateSkipped: boolean }> {
    const decision = await this.deps.store.get(id);
    const note = request.note?.trim() ?? "";
    const gate = signatureGate(decision, await this.deps.registry.list());
    const required = needsSignature(decision, gate.on);
    const gateSkipped = !required && needsSignature(decision, true);
    let signature;
    if (required) {
      if (request.assertion === undefined || signer === undefined) {
        throw new DecisionError(
          request.by === "remote"
            ? `${id} asks before "${decision.posted.askFirst}"; sign the answer with a passkey registered for this page`
            : `${id} asks before "${decision.posted.askFirst}"; answer it on the inbox page, where your passkey signs it: ${this.deps.url}`,
        );
      }
      signature = await signer.verifyAnswer(decision, request.chosen, note, request.assertion);
    }
    const answered = await this.deps.store.answer(id, {
      chosen: request.chosen,
      note,
      by: request.by,
      ...(request.digest !== undefined ? { digest: request.digest } : {}),
      ...(signature !== undefined ? { signature } : {}),
    });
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
              : isClerkFindingQuestion(answered)
                ? `${id}: the owner chose "${request.chosen}" (${optionLabel(answered, request.chosen)}). Klyro's clerk acts on it; nothing to do.`
                : `${id}: the owner chose "${request.chosen}" (${optionLabel(answered, request.chosen)})${note !== "" ? `, noting: ${note}` : ""}${signature !== undefined ? "; signed with the owner's passkey" : ""}. Read it with \`klyro decision show ${id}\`; mark it with \`klyro decision acted ${id} ${request.chosen}\` once done.`,
        },
        ...(gateSkipped ? [{ type: "gate-skipped" as const, ...about, detail: unsignedAnswerDetail(id, gate.source) }] : []),
      ]);
    } catch {
      // The answer is saved; the asker still finds it with `klyro decision wait` or `show`.
      told = false;
    }
    return { view: await this.viewOf(answered), told, gateSkipped };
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
   * when a check fails, none. Each decision's manager hears of it.
   */
  async answerBatch(request: BatchAnswerRequest, signer: Signer): Promise<{ views: DecisionView[]; told: boolean }> {
    const decisions = await this.batchDecisions(request.entries);
    const signature = await signer.verifyBatch(decisions, request.chosen, request.assertion);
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

/** `requireSignature` for the decision's track, and where its value comes from. */
function signatureGate(decision: Decision, tracks: readonly TrackEntry[]): { on: boolean; source: GateSource } {
  const track = parseTicketRef(decision.posted.track);
  const entry = tracks.find((e) => sameTicket(e.ref, track));
  // Signing stays on unless the owner turned it off, and always on a track that is not registered.
  if (entry === undefined) return { on: true, source: "default" };
  return { on: entry.switches.requireSignature !== false, source: entry.gateSources.requireSignature };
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

/** Whether a posted decision's id starts with `prefix`, a prefix only Klyro's clerk uses, in any case. */
function claimsReservedPrefix(input: unknown, prefix: string): boolean {
  if (input === null || typeof input !== "object") return false;
  const id = (input as Record<string, unknown>).id;
  return typeof id === "string" && id.trim().toLowerCase().startsWith(prefix);
}

/** The event text for an answered trust decision: the clerk acts on it, not the manager. */
function trustAnsweredDetail(id: string, decision: Decision, chosen: string): string {
  return `${id}: the owner chose "${chosen}" (${optionLabel(decision, chosen)}); Klyro's clerk acts on it; do nothing.`;
}
