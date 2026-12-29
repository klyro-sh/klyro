/**
 * The triage's part of a clerk run (SPEC.md "Triage pull requests"): follows
 * the pull requests on the triage's record, asks the owner about each one that
 * is ready, and merges it on their answer, signed unless
 * `selfImprovement.requireSignature` is off, or without asking while
 * `selfImprovement.autoMerge` is on, auto update does not follow the branch,
 * and nothing about it asks. While `selfImprovement.qualityGate` is off, one
 * is ready without passed gate results. The record only says which ones to look at:
 * everything a merge rests on is read fresh from GitHub, by the rules a
 * ticket's pull request goes through (./merge-rules.ts). What stands against
 * one, by the same reads, goes on the record of ../triage-trouble.ts, and
 * ./triage-tell.ts tells the triage; where each one stands goes on that of
 * ../triage-standing.ts, for the Board. It writes no event, since no manager
 * listens, and calls no model.
 */
import type { z } from "zod";
import type { ChangeOrigin, LinkedPull } from "../codehost/codehost.js";
import { STRICT_TRIAGE_MERGE_RULES, type TriageMergeRules } from "../config.js";
import { type Decision, isTriageQuestion, type postSchema } from "../decisions/model.js";
import type { SignatureCheck } from "../decisions/passkey.js";
import { TRIAGE_UNSIGNED_RECORD_LINE, triageMergeRecordLine, withGateRecord } from "../gates.js";
import { type ChangeRef, changeRepo, formatChangeRef, formatTicketRef, parseChangeRef, sameChange, type TicketRef, ticketIdentity } from "../refs.js";
import { forgetTriageChange, notFollowed, readTriageChanges, type TriageChange } from "../sessions/triage-change.js";
import { safeText } from "../text.js";
import { marksFor } from "../tracker/marks.js";
import { type OriginSeen, type TriageSeen, TriageStandings } from "../triage-standing.js";
import type { TriageTrouble, TroubleRead } from "../triage-trouble.js";
import type { ClerkDeps } from "./clerk.js";
import { errorReason } from "./errors.js";
import { triageQuestionId } from "./merge-hold.js";
import { type FileChecks, hasConflicts, mergeEvidence, notReadyTimer, pullFacts, pullFileChecks, pullKey, qualityGateGaps, type Readiness, readiness, settleAfresh, settled } from "./merge-rules.js";
import { KLYRO_REPO, TRIAGE_ALWAYS_ASK } from "./sensitive-paths.js";
import type { ClerkState } from "./state.js";

/** The gate results a triage pull request needs, unless `selfImprovement.qualityGate` is off: it is asked for no proof and no scenario. */
const TRIAGE_CONTEXTS = ["klyro/security", "klyro/review"] as const;
type TriageContext = (typeof TRIAGE_CONTEXTS)[number];

export type TriageChangesDeps = Pick<ClerkDeps, "pulls" | "registry" | "inbox" | "stateDir" | "clock" | "dryRun" | "checksApp" | "sensitivePaths" | "gates" | "triageRepo" | "triageMergeRules">;

/** What this part shares with the clerk's run. */
export interface TriageChangesRun {
  readonly state: ClerkState;
  readonly trouble: TriageTrouble;
  /** The owner's login. */
  readonly viewer: string;
  /** The tracks read fresh on this run, by their identity. */
  readonly fresh: ReadonlySet<string>;
  readonly act: (line: string) => void;
  readonly note: (line: string) => void;
  /** Writes `state` to disk at once; does nothing on a dry run. */
  readonly save: () => Promise<void>;
}

/** Follows every recorded pull request, then takes back the questions about those off the record. Never throws: a failure is a note. */
export async function followTriageChanges(deps: TriageChangesDeps, run: TriageChangesRun): Promise<void> {
  const { inbox, triageRepo } = deps;
  const { origin, inFull } = deps.pulls;
  if (inbox === undefined || triageRepo === undefined || origin === undefined || inFull === undefined) return;
  let recorded: TriageChange[];
  try {
    recorded = await readTriageChanges(deps.stateDir);
  } catch (error) {
    run.note(`the triage's pull requests are not followed: ${errorReason(error)}`);
    return;
  }
  run.trouble.keepOnly(recorded.map((r) => r.change));
  const standings = await TriageStandings.open(deps.stateDir);
  standings.keepOnly(recorded.map((r) => r.change));
  const part = new TriageChanges({ ...deps, inbox, triageRepo, origin: origin.bind(deps.pulls), inFull: inFull.bind(deps.pulls) }, run, standings);
  for (const { change } of recorded) {
    try {
      await part.follow(change);
    } catch (error) {
      run.note(`${formatChangeRef(change)}: could not be followed (${errorReason(error)}); tried again next run`);
    }
  }
  if (deps.dryRun !== true) await standings.save(run.note);
  try {
    await part.dropUnrecorded(recorded.map((r) => r.change));
  } catch (error) {
    run.note(`the triage's merge questions could not be read (${errorReason(error)}); tried again next run`);
  }
}

type Deps = TriageChangesDeps & Required<Pick<ClerkDeps, "inbox" | "triageRepo">> & Required<Pick<ClerkDeps["pulls"], "origin" | "inFull">>;

/** One question about a pull request, with what it was asked about and whether its answer counts. */
interface Question {
  readonly decision: Decision;
  /** Its first evidence line (`aboutFact`). */
  readonly about: string;
  /** Not acted on and not withdrawn: open or answered. */
  readonly live: boolean;
  /** Its answer, when that counts. */
  readonly chosen?: string;
  /** What the check of its answer's signature says; absent without an answer. */
  readonly signature?: SignatureCheck["state"];
}

/** What a read of the pull request left of its questions (`TriageChanges.standing`). */
interface Standing {
  readonly questions: readonly Question[];
  readonly current: readonly Question[];
  readonly held: boolean;
}

class TriageChanges {
  /** The questions a dry run would have withdrawn, which it reads as withdrawn from then on. */
  private readonly wouldWithdraw = new Set<string>();

  constructor(
    private readonly deps: Deps,
    private readonly run: TriageChangesRun,
    private readonly standings: TriageStandings,
  ) {}

  private get dry(): boolean {
    return this.deps.dryRun === true;
  }

  async follow(change: ChangeRef): Promise<void> {
    const seen: TriageSeen = {};
    try {
      await this.followSeen(change, seen);
    } finally {
      this.standings.record(change, seen);
    }
  }

  /** `seen` takes what each read shows, for the Board's record alone: nothing here reads it. */
  private async followSeen(change: ChangeRef, seen: TriageSeen): Promise<void> {
    const pr = formatChangeRef(change);
    const rules = await this.mergeRules();
    const origin = await this.deps.origin(change, { closes: true });
    if (origin === undefined) return this.run.note(`${pr}: GitHub shows no pull request with this number; read again next run`);
    const standing = await this.standing(change, origin, seen);
    if (standing === undefined) return;
    const { questions, held } = standing;
    const { headSha, baseRef } = origin;

    const pull = await this.deps.inFull(change);
    const { ready, gaps } = this.readinessOf(pull, rules);
    const notPassed = this.notPassed(pull);
    seen.full = { pull, changesAsked: asksForChanges(pull), ready };
    if (pull.headSha !== headSha || pull.baseRef !== baseRef || pull.state !== "open" || pull.draft) return this.run.note(`${pr}: changed while it was read; read again next run`);
    if (!held) this.run.trouble.judge(change, headSha, troubleOf(pull), pull.lastChangesReview?.id);
    const untrue = standing.current.filter((q) => gateLineIsUntrue(q, rules, notPassed));
    if (!(await this.takeBack(untrue, gateLineReason(rules, notPassed)))) return;
    const current = standing.current.filter((q) => !untrue.includes(q));
    if (!(await this.isReady(pull, current, ready, gaps))) return;

    if (held) return this.run.note(`${pr}: ready, but you answered hold for ${headSha.slice(0, 7)}; asked again after a new push`);
    if (tookBack(questions, headSha)) {
      return this.run.note(`${pr}: ready, but you withdrew its question for ${headSha.slice(0, 7)}; asked again after a new push`);
    }
    // GitHub merged this head, and this read does not show it yet.
    if (mergedOnAnswer(questions, headSha)) return this.run.note(`${pr}: already merged on your answer; read again next run`);
    const question = current.at(-1);
    if (question === undefined) return rules.autoMerge ? this.mergeOrAsk(pull, origin, standing, rules, seen) : this.ask(pull);
    const { id } = question.decision.posted;
    if (question.chosen === "merge") return this.merge(pull, question, rules, seen);
    if (question.decision.status !== "answered") return this.run.note(`${pr}: ready; waits for your answer to ${id}`);
    const why = question.signature === "invalid" ? `the signature of the answer to ${id} does not verify` : `the answer to ${id} is not signed`;
    this.run.note(`${pr}: ready; ${why}; answer it again on the inbox page`);
  }

  /**
   * What a read of the pull request does to its questions, the same for the
   * first read of a run and the one right before a merge: an answer that one of
   * them ends must not count again once the change is undone. Undefined when the
   * pull request goes no further in this run; what is left of its questions is
   * about the head and base branch of this read.
   */
  private async standing(change: ChangeRef, origin: ChangeOrigin, seen: TriageSeen): Promise<Standing | undefined> {
    const pr = formatChangeRef(change);
    const { headSha, baseRef } = origin;
    const { trouble } = this.run;
    const refused = notFollowed(change, origin, this.run.viewer, this.deps.triageRepo);
    // Before anything that can fail: this read alone ends what stood against it.
    if (origin.state !== "open") await trouble.remove(change);
    else if (origin.draft || refused !== undefined) trouble.clear(change, headSha);
    else trouble.sawHead(change, headSha);
    seen.origin = { origin, followed: refused === undefined ? "unknown" : "no", held: false };
    let questions = await this.questionsOf(change);

    // First, whatever else changed: from here on the clerk never asks about this head again.
    const holds = questions.filter((q) => q.live && q.chosen === "hold" && isAboutHead(q, headSha));
    const held = holds.length > 0 || questions.some((q) => q.decision.acted?.chosen === "hold" && isAboutHead(q, headSha));
    if (held) trouble.clear(change, headSha);
    if (!(await this.takeBack(holds, "you answered hold"))) return;
    questions = questions.filter((q) => !holds.includes(q));
    const live = questions.filter((q) => q.live);

    if (origin.state !== "open") return void (await this.finish(change, origin, live));
    if (refused !== undefined) return void (await this.leave(change, headSha, live, `${pr} ${refused}`));
    const closing = await this.closing(origin);
    seen.origin = { origin, followed: followedBy(closing), held: held || tookBack(questions, headSha) };
    if (closing?.track === true) {
      trouble.clear(change, headSha);
      return void (await this.leave(change, headSha, live, `${pr} ${closing.why}`));
    }
    if (closing !== undefined) return void this.run.note(`${pr}: ${closing.why}; not asked about or merged this run`);

    const stale = live.filter((q) => q.about !== aboutFact(origin));
    if (!(await this.takeBack(stale, `${pr} has another head or base branch now: ${headSha.slice(0, 7)} into ${safeText(baseRef)}`))) return;
    const current = live.filter((q) => !stale.includes(q));
    if (origin.draft) return void this.run.note(`${pr}: a draft; followed once it is ready for review`);
    return { questions, current, held };
  }

  /** Withdraws every triage question whose pull request is not on record. */
  async dropUnrecorded(recorded: readonly ChangeRef[]): Promise<void> {
    for (const decision of (await this.deps.inbox.store.list()).filter(isTriageQuestion)) {
      try {
        const pr = parseChangeRef(decision.posted.pr ?? decision.posted.track);
        if (recorded.some((change) => sameChange(change, pr))) continue;
        const question = await this.questionFrom(decision);
        if (question.live) await this.takeBack([question], `${formatChangeRef(pr)} is not on the triage's record`);
      } catch (error) {
        // One that cannot be handled keeps no other from being withdrawn.
        this.run.note(`${decision.posted.id}: could not be handled (${errorReason(error)}); tried again next run`);
      }
    }
  }

  /** Every question about this pull request that carries the triage's mark, oldest first. */
  private async questionsOf(change: ChangeRef): Promise<Question[]> {
    const decisions = await this.deps.inbox.store.list({ pr: formatChangeRef(change) });
    return Promise.all(decisions.filter(isTriageQuestion).map((d) => this.questionFrom(d)));
  }

  private async questionFrom(decision: Decision): Promise<Question> {
    const live = decision.status !== "withdrawn" && decision.acted === undefined && !this.wouldWithdraw.has(decision.posted.id);
    const question = { decision, about: decision.posted.evidence[0]?.fact ?? "", live };
    if (!live || decision.status !== "answered") return question;
    // The inbox says whether the answer counts, by `selfImprovement.requireSignature` as it is now.
    const { settled: counts, signature } = await this.deps.inbox.viewOf(decision);
    const chosen = counts ? decision.answer?.chosen : undefined;
    return { ...question, signature: signature.state, ...(chosen !== undefined ? { chosen } : {}) };
  }

  /**
   * Withdraws these questions, but marks a hold that counts acted on instead,
   * so it still stands when the pull request comes back to that head. False
   * when the owner answered or withdrew one meanwhile: the caller then does
   * nothing more for the pull request in this run.
   */
  private async takeBack(questions: readonly Question[], why: string): Promise<boolean> {
    const { store } = this.deps.inbox;
    for (const { decision, chosen } of questions) {
      const { id } = decision.posted;
      const hold = chosen === "hold";
      if (!this.dry) {
        try {
          if (hold) await store.acted(id, "hold");
          else if ((await store.withdraw(id, why, { by: "clerk", answerAt: decision.answer?.at })).withdrawn?.by !== "clerk") throw new Error("you withdrew it");
        } catch (error) {
          this.run.note(`${decision.posted.pr ?? id}: ${id} changed since it was read (${errorReason(error)}); read again next run`);
          return false;
        }
      } else if (!hold) this.wouldWithdraw.add(id);
      this.run.act(hold ? `keep ${decision.posted.pr ?? id} unmerged: you answered ${id} with "hold"` : `withdraw ${id}: ${why}`);
    }
    return true;
  }

  /** A merged or closed one: settles its questions and takes it off the record. */
  private async finish(change: ChangeRef, origin: ChangeOrigin, live: readonly Question[]): Promise<void> {
    const pr = formatChangeRef(change);
    const { store } = this.deps.inbox;
    const approved = live.filter((q) => origin.state === "merged" && q.chosen === "merge" && isAboutHead(q, origin.headSha));
    for (const { decision } of approved) {
      if (!this.dry) await store.acted(decision.posted.id, "merge");
      this.run.act(`mark ${decision.posted.id} acted on: ${pr} is merged`);
    }
    if (!(await this.takeBack(live.filter((q) => !approved.includes(q)), `${pr} is ${origin.state}`))) return;
    if (!this.dry) {
      await forgetTriageChange(this.deps, change);
      const { readySince, pullFiles, dependencies } = this.run.state;
      for (const kept of [readySince, pullFiles, dependencies]) delete kept[pullKey(change)];
    }
    this.run.act(`take ${pr} off the triage's record: it is ${origin.state}`);
  }

  /** One the clerk does not follow now: it stays on record, and its questions go. */
  private async leave(change: ChangeRef, headSha: string, live: readonly Question[], why: string): Promise<void> {
    this.run.note(`${why}; not followed`);
    // GitHub gives no time for all of these, so the next settle time counts from when the clerk sees it ready again.
    const { state } = this.run;
    settleAfresh(state, change, this.deps.clock.now());
    delete state.readySince[pullKey(change)];
    await this.takeBack(live, `${why} (at ${headSha.slice(0, 7)})`);
  }

  /** Why what it closes keeps it back: it is a track's (`track`), or that cannot be judged on this run. Undefined when nothing does. */
  private async closing({ closes }: ChangeOrigin): Promise<{ readonly track: boolean; readonly why: string } | undefined> {
    const tickets = closes?.tickets ?? [];
    // Read again: this run may have closed a finished track.
    const tracks = (await this.deps.registry.list()).map((entry) => entry.ref);
    const ownedBy = (ticket: TicketRef): string | undefined => {
      const own = tracks.find((track) => ticketIdentity(track) === ticketIdentity(ticket));
      if (own !== undefined) return formatTicketRef(own);
      const known = this.run.state.tickets[ticketIdentity(ticket)]?.track.toLowerCase();
      return tracks.map(formatTicketRef).find((track) => track.toLowerCase() === known);
    };
    for (const ticket of tickets) {
      const track = ownedBy(ticket);
      if (track !== undefined) return { track: true, why: `closes ${formatTicketRef(ticket)}, which belongs to the track ${track}: take the closing line out, or merge it yourself` };
    }
    if (closes === undefined || tickets.length < closes.count) return { track: false, why: "GitHub did not name every issue it closes" };
    const unread = tracks.find((track) => !this.run.fresh.has(ticketIdentity(track)));
    if (tickets.length > 0 && unread !== undefined) return { track: false, why: `it closes an issue, and the track ${formatTicketRef(unread)} was not read this run, so whose issue it is cannot be told` };
    return undefined;
  }

  private readinessOf(pull: LinkedPull, { qualityGate }: TriageMergeRules): { readonly ready: Readiness; readonly gaps: readonly string[] } {
    // With the gate off, one that failed or is pending still keeps it back: GitHub counts it among the checks.
    const gaps = qualityGate ? qualityGateGaps(pull, this.run.viewer, this.deps.checksApp ?? null, TRIAGE_CONTEXTS) : [];
    return { ready: readiness(pull, gaps), gaps };
  }

  /** The gate results that have not passed on its head, whether they keep it back or not. */
  private notPassed(pull: LinkedPull): readonly TriageContext[] {
    return TRIAGE_CONTEXTS.filter((context) => qualityGateGaps(pull, this.run.viewer, this.deps.checksApp ?? null, [context]).length > 0);
  }

  /** Whether it is ready and has settled; notes why not. A conflict or a change request takes its questions back. */
  private async isReady(pull: LinkedPull, live: readonly Question[], ready: Readiness, gaps: readonly string[]): Promise<boolean> {
    const pr = formatChangeRef(pull.ref);
    const { state } = this.run;
    const now = this.deps.clock.now();
    if (ready.unmet.length > 0 || !ready.mergeable) {
      const changesAsked = asksForChanges(pull);
      const timer = notReadyTimer(state, pull, ready, now);
      const why = [...ready.unmet.map((u) => u.why), ...(changesAsked ? ["changes requested"] : []), ...gaps, ...(ready.mergeable ? [] : [`merge state ${pull.mergeState}`])];
      this.run.note(timer === "kept" ? `${pr}: ready, but GitHub has not worked out yet whether it can merge; checked again next run` : `${pr}: not ready (${why.join("; ")})`);
      if (hasConflicts(pull) || changesAsked) await this.takeBack(live, `${pr} has ${hasConflicts(pull) ? "conflicts" : "changes requested"}`);
      return false;
    }
    const settle = settled(state, pull, now);
    if (!settle.settled) this.run.note(settle.note);
    return settle.settled;
  }

  /** What decides about the triage's pull requests, read afresh. */
  private async mergeRules(): Promise<TriageMergeRules> {
    return (await this.deps.triageMergeRules?.()) ?? STRICT_TRIAGE_MERGE_RULES;
  }

  /** What its files hold; notes why when they cannot be read. `for`: a merge without asking, whose rules are stricter, or a question asked anyway. */
  private async filesOf(pull: LinkedPull, use: { readonly for: "auto-merge" | "question" }): Promise<FileChecks | undefined> {
    const repo = changeRepo(pull.ref);
    const read = await pullFileChecks(this.deps.pulls, this.run.state, pull, this.deps.clock.now(), {
      // A fork of Klyro holds Klyro's own sensitive files too.
      repos: use.for === "auto-merge" ? [repo, KLYRO_REPO] : [repo],
      // Named in every question, whatever `gates.holdNewDependencies` says.
      holdDependencies: true,
      sensitivePaths: this.deps.sensitivePaths ?? [],
      sensitiveExcept: this.deps.gates?.sensitiveExcept ?? [],
      ...(use.for === "auto-merge" ? { alwaysAsk: TRIAGE_ALWAYS_ASK, klyrosOwn: isKlyrosOwn(pull) } : {}),
    });
    if (read.files === undefined) this.run.note(read.note);
    return read.files;
  }

  /** With `selfImprovement.autoMerge` on and no question left about this head: asks when something about it does, else merges. */
  private async mergeOrAsk(pull: LinkedPull, origin: ChangeOrigin, { questions }: Standing, rules: TriageMergeRules, seen: TriageSeen): Promise<void> {
    const files = await this.filesOf(pull, { for: "auto-merge" });
    if (files === undefined) return;
    const reasons = [...(rules.updatesFromBranch ? [INSTALLS_MERGED] : []), ...this.askReasons(pull, origin, questions, files)];
    if (reasons.length > 0) return this.post(pull, files, `The daily triage opened this pull request. \`selfImprovement.autoMerge\` is on, but Klyro asks about this one: ${reasons.join("; ")}.`);
    return this.mergeByItself(pull, files.excepted, rules, seen);
  }

  /** Why this one still asks while `selfImprovement.autoMerge` is on, in Klyro's own words. */
  private askReasons(pull: LinkedPull, origin: ChangeOrigin, questions: readonly Question[], files: FileChecks): string[] {
    // Without the gates, the strict value holds.
    const holdsDependencies = this.deps.gates?.holdNewDependencies !== false && files.dependencies.length > 0;
    return [
      ...(files.reachesOthers.length > 0 ? [REACHES_OTHERS] : []),
      ...(files.alwaysAsk.length > 0 ? ["it changes files that always ask, which no `gates.sensitiveExcept` lifts"] : []),
      ...(files.sensitive.length > 0 ? ["it changes sensitive files"] : []),
      ...(files.capped ? ["its file list may be cut off"] : []),
      ...(holdsDependencies ? ["it adds or changes dependencies"] : []),
      ...(origin.askBeforeMerge ? [`it has the label \`${marksFor(pull.ref.provider).askBeforeMerge}\``] : []),
      ...(uncountedHold(questions, pull.headSha) ? ['an earlier question about this head was answered "hold", and that answer did not count'] : []),
    ];
  }

  private async ask(pull: LinkedPull): Promise<void> {
    const files = await this.filesOf(pull, { for: "question" });
    if (files !== undefined) await this.post(pull, files, ALWAYS_ASKED);
  }

  private async post(pull: LinkedPull, files: FileChecks, why: string): Promise<void> {
    const pr = formatChangeRef(pull.ref);
    if (!this.dry) {
      try {
        // Every earlier question under this id is settled, so this one takes the next number.
        await this.deps.inbox.post(mergeQuestion(pull, this.notPassed(pull), files, why), { clerk: true, fresh: true });
      } catch (error) {
        return this.run.note(`${pr}: the merge question could not be posted (${errorReason(error)}); asked again next run`);
      }
    }
    this.run.act(`ask in the inbox whether to merge ${pr}`);
  }

  /**
   * Merges without asking, once everything that could stop it is read again.
   * The record comes first, as a comment and then its mark in `clerk.json`:
   * a record too many is better than a merge nobody can trace.
   */
  private async mergeByItself(pull: LinkedPull, excepted: number, before: TriageMergeRules, seen: TriageSeen): Promise<void> {
    const pr = formatChangeRef(pull.ref);
    const { headSha } = pull;
    // First, so that the label and the questions are still the last thing read of GitHub and the inbox.
    const last = await this.stillReady(pull, before, seen);
    if (last === undefined) return;
    const notPassed = this.notPassed(last);
    const origin = await this.deps.origin(pull.ref, { closes: true });
    if (origin === undefined) return this.run.note(`${pr}: GitHub shows no pull request with this number; read again next run`);
    const standing = await this.standing(pull.ref, origin, seen);
    if (standing === undefined) return;
    const { questions, held } = standing;
    // `live` is as this read found it, so a question that `standing` just took back counts too.
    const asked = held || tookBack(questions, headSha) || mergedOnAnswer(questions, headSha) || uncountedHold(questions, headSha) || questions.some((q) => q.live && isAboutHead(q, headSha));
    if (asked || origin.askBeforeMerge || aboutFact(origin) !== aboutFact(pull)) return this.run.note(`${pr}: it, its label or its questions changed right before the merge; read again next run`);
    // Last, so that turning it off, or auto update on, counts up to the end.
    const rules = await this.mergeRules();
    if (!rules.autoMerge) return this.run.note(`${pr}: selfImprovement.autoMerge is off by now, or the config cannot be read; not merged this run`);
    if (rules.updatesFromBranch) return this.run.note(`${pr}: this machine installs what is merged by itself by now (updates.auto is on and updates.channel is branch); not merged this run`);
    if (this.needsGate(pr, rules, notPassed)) return;
    if (!(await this.recordMerge(pull, { word: "automerge", excepted, line: triageMergeRecordLine(excepted), of: "a merge without asking" }, notPassed))) return;
    await this.squash(pull);
  }

  /** A fresh full read, when it shows the same head, still ready by the rules read first. Undefined, with a note, when it does not. */
  private async stillReady({ ref, headSha }: LinkedPull, rules: TriageMergeRules, seen: TriageSeen): Promise<LinkedPull | undefined> {
    const pull = await this.deps.inFull(ref);
    const { ready } = this.readinessOf(pull, rules);
    seen.full = { pull, changesAsked: asksForChanges(pull), ready };
    if (pull.headSha === headSha && ready.unmet.length === 0 && ready.mergeable) return pull;
    this.run.note(`${formatChangeRef(ref)}: its approval, checks, merge state or gate results changed right before the merge; read again next run`);
    return undefined;
  }

  /** Whether the rules read last stop a merge that lacks these gate results; notes why. */
  private needsGate(pr: string, { qualityGate }: TriageMergeRules, notPassed: readonly TriageContext[]): boolean {
    if (!qualityGate || notPassed.length === 0) return false;
    this.run.note(`${pr}: ${areNotPassed(notPassed)}, and selfImprovement.qualityGate is on by now, or the config cannot be read; not merged this run`);
    return true;
  }

  /** Leaves the comment that says what let this head merge, once for each `key`; none when it skipped nothing. False when it or its mark could not be written. */
  private async recordMerge(pull: LinkedPull, { word, excepted, line: skipped, of }: SkippedAnswer, notPassed: readonly TriageContext[]): Promise<boolean> {
    const line = withGateRecord(skipped, notPassed);
    if (line === undefined) return true;
    const pr = formatChangeRef(pull.ref);
    const { state, save } = this.run;
    const key = `triage-record:${pullKey(pull.ref)}:${pull.headSha}:${[word, ...notPassed.map((context) => context.slice("klyro/".length))].join("+")}:${excepted}`;
    if (state.sent[key] !== undefined) return true;
    if (!this.dry) {
      try {
        if (this.deps.pulls.comment === undefined) throw new Error("this code host cannot post comments");
        await this.deps.pulls.comment(pull.ref, line);
      } catch (error) {
        this.run.note(`${pr}: the record of this merge could not be posted (${errorReason(error)}); not merged this run`);
        return false;
      }
      // Stays when the save fails: the comment is there, so a later save of this run may still record it.
      state.sent[key] = this.deps.clock.now();
      try {
        await save();
      } catch (error) {
        this.run.note(`${pr}: the record of this merge could not be saved (${errorReason(error)}); not merged this run`);
        return false;
      }
    }
    this.run.act(`post the record of ${of} on ${pr}`);
    return true;
  }

  /** The merge itself, at the head that was read. False when it is not confirmed. */
  private async squash(pull: LinkedPull): Promise<boolean> {
    const pr = formatChangeRef(pull.ref);
    if (!this.dry) {
      try {
        await this.deps.pulls.merge(pull.ref, pull.headSha);
      } catch (error) {
        this.run.note(`${pr}: GitHub did not confirm the merge (${errorReason(error)}); tried again next run`);
        return false;
      }
    }
    this.run.act(`squash-merge ${pr} at ${pull.headSha.slice(0, 7)}`);
    return true;
  }

  /** Merges on this answer, once it and the pull request are read again and are unchanged. One without a signature, or without a passed gate result, leaves its record first, as in `mergeByItself`. */
  private async merge(pull: LinkedPull, question: Question, before: TriageMergeRules, seen: TriageSeen): Promise<void> {
    const pr = formatChangeRef(pull.ref);
    const answered = question.decision;
    const { id } = answered.posted;
    const { store } = this.deps.inbox;
    // With the gate on, a ready one has passed it. With it off, the record names what the last read shows.
    const last = before.qualityGate ? pull : await this.stillReady(pull, before, seen);
    if (last === undefined) return;
    const notPassed = this.notPassed(last);
    if (notPassed.length > 0 && gateLineOf(question) !== GATE_NOT_PASSED) return this.run.note(`${pr}: ${areNotPassed(notPassed)} any more right before the merge, and ${id} says both did; read again next run`);
    const origin = await this.deps.origin(pull.ref, { closes: true });
    if (origin === undefined) return this.run.note(`${pr}: GitHub shows no pull request with this number; read again next run`);
    // Reads the answer again too, after the pull request, since the owner can change it at any moment.
    const standing = await this.standing(pull.ref, origin, seen);
    if (standing === undefined) return;
    const now = standing.current.find((q) => q.decision.posted.id === id);
    if (standing.held || now?.chosen !== "merge" || now.about !== aboutFact(pull) || now.decision.digest !== answered.digest || now.decision.answer?.at !== answered.answer?.at) {
      return this.run.note(`${pr}: it or the answer to ${id} changed right before the merge; read again next run`);
    }
    // Last, so that turning the gate on counts up to the end.
    if (notPassed.length > 0 && this.needsGate(pr, await this.mergeRules(), notPassed)) return;
    if (!(await this.recordMerge(pull, now.signature === "signed" ? SIGNED : UNSIGNED, notPassed))) return;
    if (!(await this.squash(pull)) || this.dry) return;
    try {
      await store.acted(id, "merge");
    } catch (error) {
      this.run.note(`${pr}: merged, but ${id} could not be marked acted on (${errorReason(error)}); done next run`);
    }
  }
}

/** A repo that requires no review has no decision of GitHub's, so a writer's standing request counts by itself. */
const asksForChanges = (pull: LinkedPull): boolean => pull.reviewDecision === "changes_requested" || pull.lastChangesReview !== undefined;

/** What a full read shows of each cause. Checks that still run, and a merge state GitHub still works out, show nothing. */
function troubleOf(pull: LinkedPull): TroubleRead {
  const conflict = hasConflicts(pull);
  const conflictKnown = conflict || pull.mergeState !== "unknown";
  return {
    checks: pull.checks === "failure" ? true : pull.checks === "pending" ? undefined : false,
    changes: asksForChanges(pull),
    conflict: conflictKnown ? conflict : undefined,
  };
}

/**
 * A question's first evidence line, which the owner's signature covers. What a
 * question was asked about is never read out of it: the line is compared with
 * the one the head and base branch read now give. Changing the words takes back
 * the questions asked in the old ones, and they are asked again.
 */
const headPart = (headSha: string): string => `The head commit is ${headSha}, `;
const aboutFact = ({ headSha, baseRef }: Pick<LinkedPull, "headSha" | "baseRef">): string => `${headPart(headSha)}and the base branch is ${safeText(baseRef)}`;

const isAboutHead = (question: Question, headSha: string): boolean => question.about.startsWith(headPart(headSha));

/** The fact of a question that says what its gate results were. The clerk compares it whole, so other words take back the questions asked in the old ones while the gate is off. */
const GATE_PASSED = `Klyro's security gate and code review passed on this head (${TRIAGE_CONTEXTS.join(", ")})`;
const GATE_NOT_PASSED = "Klyro's security gate and code review have not both passed on this head, and `selfImprovement.qualityGate` is off";
const gateLine = (notPassed: readonly TriageContext[]): string => (notPassed.length === 0 ? GATE_PASSED : GATE_NOT_PASSED);
const gateLineOf = ({ decision }: Question): string | undefined => decision.posted.evidence.find(({ fact }) => fact === GATE_PASSED || fact === GATE_NOT_PASSED)?.fact;

/**
 * Whether a question says something of the gate that no longer holds. With the
 * gate on, one that says both passed stays while a result does not count, as
 * its answer then waits. A config that cannot be read takes none back.
 */
function gateLineIsUntrue(question: Question, { qualityGate, configRead }: TriageMergeRules, notPassed: readonly TriageContext[]): boolean {
  if (!configRead) return false;
  return qualityGate ? gateLineOf(question) === GATE_NOT_PASSED : gateLineOf(question) !== gateLine(notPassed);
}

const areNotPassed = (notPassed: readonly TriageContext[]): string => `${notPassed.join(" and ")} ${notPassed.length === 1 ? "has" : "have"} not passed`;

function gateLineReason({ qualityGate }: TriageMergeRules, notPassed: readonly TriageContext[]): string {
  if (qualityGate) return "selfImprovement.qualityGate is on again";
  return notPassed.length === 0 ? `${TRIAGE_CONTEXTS.join(" and ")} both passed on this head` : `${areNotPassed(notPassed)} on this head, and the question does not say so`;
}

/** What let a merge go ahead: its word and number in the mark, its comment, and the run's own words for it. */
interface SkippedAnswer {
  readonly word: string;
  readonly excepted: number;
  /** Missing for a signed answer, which skips nothing by itself. */
  readonly line?: string;
  readonly of: string;
}
const UNSIGNED: SkippedAnswer = { word: "requiresignature", excepted: 0, line: TRIAGE_UNSIGNED_RECORD_LINE, of: "a merge on an unsigned answer" };
const SIGNED: SkippedAnswer = { word: "gate", excepted: 0, of: "a merge without a passed gate" };

/** What the issues it closes say about following it: a track's ticket is not the triage's, and one that cannot be judged says nothing. */
function followedBy(closing: { readonly track: boolean } | undefined): OriginSeen["followed"] {
  if (closing === undefined) return "yes";
  return closing.track ? "no" : "unknown";
}

/** Whether the owner took a question about this head back: a withdrawal without `by` is theirs. */
const tookBack = (questions: readonly Question[], headSha: string): boolean =>
  questions.some((q) => isAboutHead(q, headSha) && q.decision.withdrawn !== undefined && q.decision.withdrawn.by === undefined);

const mergedOnAnswer = (questions: readonly Question[], headSha: string): boolean => questions.some((q) => isAboutHead(q, headSha) && q.decision.acted?.chosen === "merge");

/** A "hold" about this head that did not count, also one in a question the clerk took back since: the owner did not want it merged. */
const uncountedHold = (questions: readonly Question[], headSha: string): boolean =>
  questions.some((q) => isAboutHead(q, headSha) && q.decision.answer?.chosen === "hold" && q.chosen !== "hold" && q.decision.acted === undefined);

/** Whether it is in Klyro's public repo, whose branch others install Klyro from and work on. */
const isKlyrosOwn = ({ ref }: LinkedPull): boolean => changeRepo(ref).toLowerCase() === KLYRO_REPO;

/** Why one asks there that changes a file outside `RUNS_NOWHERE`. */
const REACHES_OTHERS =
  "in Klyro's own repository only `SPEC.md` and files in `changes/` merge without a question, since what merges there reaches the installs that update themselves from this branch and, for tests, the machines and sessions that run them";

/** Why every one asks while auto update follows the branch: a merge nobody looked at would run here unseen. */
const INSTALLS_MERGED = "this machine installs what is merged by itself (`updates.auto` is on and `updates.channel` is `branch`)";

/** The question's `why` while `selfImprovement.autoMerge` is off. */
const ALWAYS_ASKED = "The daily triage opened this pull request and it is on no track, so Klyro merges it only with your go-ahead.";

function mergeQuestion(pull: LinkedPull, notPassed: readonly TriageContext[], files: FileChecks, why: string): z.input<typeof postSchema> {
  const pr = formatChangeRef(pull.ref);
  const fixed = [
    { fact: aboutFact(pull), source: pull.url },
    ...pullFacts(pull),
    { fact: gateLine(notPassed), source: `${pull.url}#security-and-review` },
  ];
  return {
    id: triageQuestionId(pull),
    triage: true,
    track: pr,
    pr,
    session: "clerk",
    kind: "approval",
    question: `Merge ${pr} from the triage into ${safeText(pull.baseRef)}?`,
    why,
    evidence: mergeEvidence(fixed, files.dependencies, `${pull.url}/files`, { files: [...files.alwaysAsk.map((name) => `${name} (always asks)`), ...files.sensitive], capped: files.capped }),
    options: [
      {
        id: "merge",
        label: "Merge it",
        effect: `The clerk squash-merges ${pr} at ${pull.headSha.slice(0, 7)} on its next run.`,
        example: `${pr} is merged within about ten minutes.`,
      },
      {
        id: "hold",
        label: "Hold it",
        effect: `${pr} stays open, and the clerk does not ask again about this head.`,
        example: "You look at the change first. The clerk asks again after a new push, or you merge it on GitHub yourself.",
      },
    ],
    recommended: "merge",
    recommendedBecause: notPassed.length === 0 ? "It is green, approved on its head, past the security gate and the code review, and has settled." : "It is green, approved on its head, and has settled.",
    meanwhile: "The pull request stays open. A new push, another base branch, a conflict or a change request withdraws this question; the clerk asks again when the pull request is ready.",
    askFirst: "merge",
  };
}
