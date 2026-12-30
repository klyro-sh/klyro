/**
 * The run that publishes an approved draft as an ordinary track (SPEC
 * "Publishing a draft"), in plain code. It takes the steps of
 * `publish-steps.ts` in order and records each in the store before and after
 * its call, so that a run which stopped goes on there and opens nothing twice.
 * No error of it repeats a text of the draft: a tracker's message can quote
 * the title or the body it was sent.
 */
import { join } from "node:path";
import type { Clock } from "../clock.js";
import type { ReadAccess } from "../codehost/access.js";
import type { KlyroConfig } from "../config.js";
import type { PasskeyStore } from "../decisions/passkey.js";
import type { EventBus } from "../events/bus.js";
import type { Runner } from "../exec.js";
import { parseRepo } from "../github/refs.js";
import { LockTimeoutError, withLock } from "../lock.js";
import { formatTicketRef, parseTicketRef, sameTicket, ticketIdentity, type TicketRef } from "../refs.js";
import { safeText } from "../text.js";
import type { Trackers } from "../tracker/registry.js";
import { type ListedTicket, type Tracker, TicketWriteUnconfirmedError } from "../tracker/tracker.js";
import { traitsFor } from "../tracker/traits.js";
import type { TrackService } from "../tracks/service.js";
import { approvalStanding } from "./approval.js";
import { oneRepository, readAccessOf, tooLong } from "./check.js";
import { bodyHash, issueMarker, issueTexts, MAX_ISSUE_TITLE, MAX_PARENT_BODY, MAX_TICKET_BODY } from "./issue-text.js";
import { type Draft, type DraftContent, type DraftPublishing, type DraftRevision, type DraftState, opensIssue, type PublishedStep, type PublishTarget, stepKind } from "./model.js";
import { type CheckProblem, DraftNames } from "./problems.js";
import { type PublishStep, publishSteps } from "./publish-steps.js";
import { checkSecrets } from "./secret-check.js";
import { DraftError, type DraftStore, draftsDir, newestOf } from "./store.js";

/** What a run reaches beyond the drafts. Each is made only when a run needs it. */
export interface PublishServices {
  /** Signs in. */
  readonly trackers: (providers: KlyroConfig["providers"]) => Promise<{ readonly trackers: Trackers; readonly tracks: Pick<TrackService, "add"> }>;
  readonly events: () => Pick<EventBus, "read" | "append">;
}

export interface PublishDeps {
  readonly store: DraftStore;
  readonly passkeys: PasskeyStore;
  readonly clock: Clock;
  readonly run: Runner;
  readonly stateDir: string;
  readonly providers: () => Promise<KlyroConfig["providers"]>;
  readonly publishing: PublishServices;
}

/** An issue as the record of publishing keeps it. */
export type OpenedIssue = NonNullable<PublishedStep["issue"]>;

export interface PublishOptions {
  /** Where the parent issue goes: one of the repositories the draft changes, the first by default. */
  readonly parentRepo?: string;
  /** The hash of the revision the owner said yes to. A run whose approved revision has another one is refused. */
  readonly hash?: string;
  /** Called after each step that this run finished, with the issue it opened or found. */
  readonly onStep?: (step: PublishStep, issue?: OpenedIssue) => void;
}

/** A run that stopped at a step. Running it again goes on there. */
export class PublishStoppedError extends DraftError {
  constructor(
    message: string,
    /** The name of the step. */
    readonly step: string,
    /** How long to wait before the next run, where that matters. */
    readonly waitMs?: number,
  ) {
    super(message);
    this.name = "PublishStoppedError";
  }
}

/** How long a lost request may still arrive, and a list of issues may lag. */
const SETTLE_MS = 2 * 60_000;
const EVENT = "track-published";
const APPROVE_AGAIN = "Approve the same revision again, then run publishing again";

/** One issue that publishing opens. */
interface IssuePlan {
  readonly step: PublishStep;
  readonly repository: string;
  readonly title: string;
  readonly body: string;
}

/** The issues of these steps, in their order. */
function issuePlans(revision: DraftRevision, steps: readonly PublishStep[], parentRepository: string): IssuePlan[] {
  const texts = issueTexts(revision);
  return steps.flatMap((step): IssuePlan[] => {
    if (step.kind === "parent") return [{ step, repository: parentRepository, title: texts.parent.title, body: texts.parent.body }];
    if (step.kind !== "ticket") return [];
    const at = revision.content.tickets.findIndex(({ id }) => id === step.ticket);
    const [ticket, text] = [revision.content.tickets[at], texts.tickets[at]];
    // Never for steps of this revision. A step left out here would go missing without a word.
    if (ticket === undefined || text === undefined) throw unchecked(revision.draft, revision.number, "a step names a ticket that it does not have");
    return [{ step, repository: ticket.repository, title: text.title, body: text.body }];
  });
}

/** The steps of a revision; a content that has no clear ones was never checked. */
function stepsOf({ draft, number, content }: DraftRevision): PublishStep[] {
  try {
    return publishSteps(content);
  } catch (error) {
    throw unchecked(draft, number, (error as Error).message);
  }
}

const unchecked = (id: string, number: number, why: string): DraftError => new DraftError(`revision ${number} of draft ${id} cannot be published: ${why}. Run the draft's checks first; they say what to change`);

/** The record of a draft whose publishing began. One with no step counts as none: nothing was opened. */
function begunOf(draft: Draft): DraftPublishing | undefined {
  return draft.publishing !== undefined && draft.publishing.steps.length > 0 ? draft.publishing : undefined;
}

/** The parent's repository in the draft's own spelling: the one asked for, else the recorded one, else the first. */
function parentRepository(revision: DraftRevision, asked: string | undefined, begun: DraftPublishing | undefined): string {
  const { repositories } = revision.content;
  if (repositories.length === 0) throw unchecked(revision.draft, revision.number, "it names no repository to change");
  const wanted = (asked ?? begun?.target.repository ?? repositories[0] ?? "").toLowerCase();
  const found = repositories.find((name) => name.toLowerCase() === wanted);
  if (found === undefined) throw new DraftError(`the parent issue of draft ${revision.draft} must be in one of the repositories the draft changes; name one of those`);
  return found;
}

/** A step that links two issues. */
export type PublishLink = PublishStep & { readonly kind: "child" | "blocked" };

/** What publishing opens and links, without a call or a write. */
export interface PublishPlan {
  readonly draft: string;
  readonly state: DraftState;
  readonly revision: { readonly number: number; readonly hash: string };
  /** In the order they are opened, the parent first. The texts are exactly what a run sends, and untrusted. */
  readonly issues: ReadonlyArray<{
    /** The name of the step that opens it. */
    readonly step: string;
    readonly repository: string;
    readonly title: string;
    readonly body: string;
    /** Whether a text is over what an issue may hold; a run then refuses. */
    readonly titleTooLong: boolean;
    readonly bodyTooLong: boolean;
  }>;
  /** Each ticket under the parent, and each "blocked by" link. */
  readonly links: readonly PublishLink[];
  /** Every step in order, with the issue it opened. */
  readonly steps: ReadonlyArray<{ readonly name: string; readonly done: boolean; readonly issue?: OpenedIssue }>;
}

/** The plan of the recorded revision when publishing began, else of the newest, in whatever state the draft is. */
export async function publishPlan(id: string, { parentRepo }: Pick<PublishOptions, "parentRepo">, { store }: Pick<PublishDeps, "store">): Promise<PublishPlan> {
  const draft = await store.get(id);
  const begun = begunOf(draft);
  const revision = await store.revision(id, begun?.revision ?? newestOf(draft).number);
  const steps = stepsOf(revision);
  const repository = parentRepository(revision, parentRepo, begun);
  if (begun !== undefined && !sameName(repository, begun.target.repository)) throw new DraftError(differs(id, [`the parent's repository was ${begun.target.repository} and is now ${repository}`]));
  return {
    draft: id,
    state: draft.state,
    revision: { number: revision.number, hash: revision.hash },
    issues: issuePlans(revision, steps, repository).map(({ step, repository, title, body }) => ({
      step: step.name,
      repository,
      title,
      body,
      titleTooLong: title.length > MAX_ISSUE_TITLE,
      bodyTooLong: body.length > (step.kind === "parent" ? MAX_PARENT_BODY : MAX_TICKET_BODY),
    })),
    links: steps.filter((step): step is PublishLink => step.kind === "child" || step.kind === "blocked"),
    steps: steps.map(({ name }) => {
      const recorded = begun?.steps.find((step) => step.name === name);
      return { name, done: recorded?.doneAt !== undefined, ...(recorded?.issue === undefined ? {} : { issue: recorded.issue }) };
    }),
  };
}

/** A repository where issues are still to open, and who can read it. */
export interface AudienceRepository {
  readonly name: string;
  /** `unknown`: the code host did not say. `unasked`: the draft has not passed its checks, so Klyro sent the name nowhere. */
  readonly visibility: ReadAccess["visibility"] | "unasked";
  /** Whether the parent issue is still to open, and goes here. */
  readonly parent: boolean;
}

/** Where the issues that are still to open go, for the revision with this hash. */
export type PublishAudience = { readonly hash: string } & (
  | { readonly to: "nowhere" }
  /** A tracker with teams: the issues go to the team, and to no repository. */
  | { readonly to: "team"; readonly prefix: string }
  /** Each once, in the order they get their first issue. */
  | { readonly to: "repositories"; readonly repositories: readonly AudienceRepository[] }
);

/** Who can read what publishing is still to open. It writes nothing and calls no tracker, and asks the code host only about a draft that passed its checks. */
export async function publishAudience(id: string, options: Pick<PublishOptions, "parentRepo">, deps: Pick<PublishDeps, "store" | "run" | "providers">): Promise<PublishAudience> {
  return audienceOf(await publishPlan(id, options, deps), deps);
}

/** The audience of a plan that was read already, so that both are of one read of the draft. */
export async function audienceOf({ state, revision: { hash }, issues, steps }: PublishPlan, deps: Pick<PublishDeps, "run" | "providers">): Promise<PublishAudience> {
  const done = new Set(steps.filter((step) => step.done).map(({ name }) => name));
  const open = issues.filter(({ step }) => !done.has(step));
  if (open.length === 0) return { hash, to: "nowhere" };
  const providers = await deps.providers();
  if (traitsFor(providers.tracker).hasTeams) {
    if (providers.linear === null) throw new DraftError("the tracker has no team in the settings; connect one first");
    return { hash, to: "team", prefix: providers.linear.prefix };
  }
  const names: string[] = [];
  for (const { repository } of open) if (!names.some((name) => sameName(name, repository))) names.push(repository);
  // The checks before a review looked for secrets; before them a name can be a pasted token.
  const checked = state === "in-review" || state === "approved";
  const repositories = await Promise.all(
    names.map(async (name): Promise<AudienceRepository> => {
      const visibility = checked ? await readAccessOf(name, { run: deps.run, providers }).then((answer) => answer.visibility, () => "unknown" as const) : "unasked";
      return { name, visibility, parent: open.some(({ step, repository }) => step === "parent" && sameName(repository, name)) };
    }),
  );
  return { hash, to: "repositories", repositories };
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const differs = (id: string, differences: readonly string[]): string => `publishing draft ${id} began with other settings: ${differences.join("; ")}. Run it again with those it began with, or abandon the draft`;

/**
 * Publishes a draft, or goes on where an earlier run stopped, and gives the
 * finished record. The caller makes sure that the owner asks. One run per
 * draft at a time.
 */
export async function publishDraft(id: string, options: PublishOptions, deps: PublishDeps): Promise<DraftPublishing> {
  const draft = await deps.store.get(id);
  if (draft.state === "published") return finished(draft);
  let entered = false;
  try {
    return await withLock(join(draftsDir(deps.stateDir), id, "publish.lock"), { clock: deps.clock, waitMs: 0 }, () => {
      entered = true;
      return publishLocked(id, options, deps);
    });
  } catch (error) {
    // Once inside, a lock that was not free is another one, such as the store's.
    if (!entered && error instanceof LockTimeoutError) throw new DraftError(`another run is publishing draft ${id} now; wait until it ends`);
    throw error;
  }
}

function finished(draft: Draft): DraftPublishing {
  if (draft.publishing === undefined) throw new DraftError(`draft ${draft.id} is published, but has no record of it`);
  return draft.publishing;
}

async function publishLocked(id: string, options: PublishOptions, deps: PublishDeps): Promise<DraftPublishing> {
  const { store } = deps;
  const draft = await store.get(id);
  if (draft.state === "published") return finished(draft);
  if (draft.state === "abandoned") throw new DraftError(await abandonedText(draft, store));
  const standing = await approvalStanding(id, deps);
  if (!standing.counts) throw new DraftError(`draft ${id} cannot be published: ${standing.why}`);
  if (options.hash !== undefined && options.hash !== standing.approval.hash) throw new DraftError(`the approved revision of draft ${id} changed, so nothing was sent; run the command again`);
  // By the approval's number: a revision written since is not the approved one.
  const revision = await store.revision(id, standing.approval.revision);
  if (revision.hash !== standing.approval.hash) throw new DraftError(`the approval of draft ${id} names another hash than revision ${revision.number} has`);
  const steps = stepsOf(revision);
  const begun = begunOf(draft);
  if (begun?.steps.some(({ name, doneAt }) => name === "register" && doneAt !== undefined) === true) {
    // The tracker has everything: a new rule of gitleaks or another sign-in must not hold up the rest.
    if (begun.hash !== revision.hash) throw new DraftError(`the approval of draft ${id} is not for the revision whose publishing began`);
    return new PublishRun(deps, revision, steps, begun, undefined, options.onStep).finish();
  }
  const { reach, record } = await prepare(revision, steps, begun, options.parentRepo, deps);
  return new PublishRun(deps, revision, steps, record, reach, options.onStep).finish();
}

/** Why an abandoned draft is not published, with the issue that may exist without being on record. */
async function abandonedText(draft: Draft, store: DraftStore): Promise<string> {
  const text = `draft ${draft.id} is abandoned and cannot be published`;
  const record = begunOf(draft);
  const open = record?.steps.find(({ name, doneAt }) => doneAt === undefined && opensIssue(stepKind(name)));
  if (record === undefined || open === undefined) return text;
  const revision = await store.revision(draft.id, record.revision);
  const issue = issuePlans(revision, stepsOf(revision), record.target.repository).find(({ step }) => step.name === open.name);
  if (issue === undefined) return text;
  return `${text}. Its step "${open.name}" was started and not finished, so its issue may exist: look in ${issue.repository} for one whose body starts with ${markerOf(draft.id, issue.step)}`;
}

const markerOf = (id: string, step: PublishStep): string => issueMarker(id, step.kind === "ticket" ? step.ticket : undefined);

/** What the steps up to `register` work with. */
interface Reach {
  readonly tracker: Tracker;
  readonly tracks: Pick<TrackService, "add">;
  readonly issues: readonly IssuePlan[];
}

/** Every check before the first call, then who is signed in, then the record. A refusal of a first run leaves `draft.json` as it was. */
async function prepare(revision: DraftRevision, steps: readonly PublishStep[], begun: DraftPublishing | undefined, parentRepo: string | undefined, deps: PublishDeps): Promise<{ reach: Reach; record: DraftPublishing }> {
  const { draft: id, content, hash } = revision;
  const repository = parentRepository(revision, parentRepo, begun);
  const issues = issuePlans(revision, steps, repository);
  const providers = await deps.providers();
  // Nothing is cleared of secrets yet, so the places are named by index alone.
  refuse(id, [...tooLong(revision, new DraftNames(content, "all")), ...(begun === undefined ? oneRepository(content, providers) : [])]);
  const secrets = await checkSecrets(content, deps.run, deps.stateDir);
  refuse(id, [...secrets.errors, ...secrets.notRun]);

  const now = { tracker: providers.tracker, repository, ...(traitsFor(providers.tracker).hasTeams && providers.linear !== null ? { team: providers.linear.team } : {}) };
  const changed = begun === undefined ? [] : differences({ ...begun.target, revision: `${begun.revision}, sha256 ${begun.hash}` }, { ...now, revision: `${revision.number}, sha256 ${hash}` });
  const { trackers, tracks } = await deps.publishing.trackers(providers);
  const tracker = trackers[providers.tracker];
  let owner: string;
  try {
    owner = await tracker.owner();
  } catch (error) {
    // Another tracker may have no sign-in; that it is another one is the thing to say.
    if (changed.length > 0) throw new DraftError(differs(id, changed));
    throw new DraftError(`Klyro could not read who is signed in to the tracker, so nothing of draft ${id} was sent: ${messageOf(error)}`);
  }
  if (begun !== undefined) {
    const all = [...changed, ...(begun.target.owner === owner ? [] : [was("the signed-in owner", begun.target.owner, owner)])];
    if (all.length > 0) throw new DraftError(differs(id, all));
    return { reach: { tracker, tracks, issues }, record: begun };
  }
  try {
    const { publishing } = await deps.store.beginPublishing(id, { hash, target: { ...now, owner } });
    return { reach: { tracker, tracks, issues }, record: publishing as DraftPublishing };
  } catch (error) {
    throw new DraftError(`Klyro could not begin the record of publishing draft ${id}, so nothing was sent: ${messageOf(error)}`);
  }
}

function refuse(id: string, problems: readonly CheckProblem[]): void {
  if (problems.length > 0) throw new DraftError(`draft ${id} cannot be published:\n${problems.map(({ where, message }) => `${where}: ${message}`).join("\n")}`);
}

const was = (what: string, before: string | undefined, now: string | undefined): string => `${what} was ${safeText(before ?? "none")} and is now ${safeText(now ?? "none")}`;

type Settings = Omit<PublishTarget, "owner"> & { readonly revision: string };

function differences(before: Settings, now: Settings): string[] {
  return [
    ...(before.revision === now.revision ? [] : [was("the revision", before.revision, now.revision)]),
    ...(before.tracker === now.tracker ? [] : [was("the tracker", before.tracker, now.tracker)]),
    ...(before.team === now.team ? [] : [was("the team", before.team, now.team)]),
    ...(sameName(before.repository, now.repository) ? [] : [was("the parent's repository", before.repository, now.repository)]),
  ];
}

const messageOf = (error: unknown): string => safeText(error instanceof Error ? error.message : String(error));

/** The kind of a tracker's error and its HTTP status: all that may be said of one that answers a title and a body. */
function kindOf(error: unknown): string {
  const { name, status, cause } = (typeof error === "object" && error !== null ? error : {}) as { name?: unknown; status?: unknown; cause?: { status?: unknown } | null };
  const kind = typeof name === "string" && /^[A-Za-z]{1,60}$/.test(name) ? name : "Error";
  const code = [status, cause?.status].find((value) => typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599);
  return code === undefined ? kind : `${kind}, HTTP ${String(code)}`;
}

function seconds(ms: number): string {
  const count = Math.ceil(ms / 1_000);
  return `${count} ${count === 1 ? "second" : "seconds"}`;
}

/** The steps of one run, each recorded before and after its call. */
class PublishRun {
  private readonly id: string;

  constructor(
    private readonly deps: PublishDeps,
    private readonly revision: DraftRevision,
    private readonly steps: readonly PublishStep[],
    private record: DraftPublishing,
    /** Absent once the track is registered: the steps left need no tracker. */
    private readonly reach: Reach | undefined,
    private readonly onStep: PublishOptions["onStep"],
  ) {
    this.id = revision.draft;
  }

  /** Takes every step that is not done, then moves the draft to `published`. */
  async finish(): Promise<DraftPublishing> {
    for (const step of this.steps) {
      if (this.recorded(step.name)?.doneAt !== undefined) continue;
      await this.checkStill(step);
      await this.take(step);
      this.onStep?.(step, this.recorded(step.name)?.issue);
    }
    try {
      return finished(await this.deps.store.publish(this.id));
    } catch (error) {
      throw new DraftError(`every step of publishing draft ${this.id} is done, but Klyro could not record that it is published: ${messageOf(error)}. Run it again; it sends nothing twice`);
    }
  }

  private recorded(name: string): PublishedStep | undefined {
    return this.record.steps.find((step) => step.name === name);
  }

  /** Stops before the step when the draft was abandoned, or the approval no longer counts for this revision. */
  private async checkStill(step: PublishStep): Promise<void> {
    const draft = await this.deps.store.get(this.id);
    if (draft.state === "abandoned") {
      // An abandon is refused once `register` is done, but one that came during its call gets here after the track was registered.
      const registered = this.recorded("register") === undefined ? "" : " Its track may be registered: `klyro track remove` takes it away";
      throw this.stop(step, "the draft was abandoned", `Klyro closes none of these issues; close them yourself.${registered}`);
    }
    const standing = await approvalStanding(this.id, this.deps);
    if (!standing.counts) throw this.stop(step, standing.why, APPROVE_AGAIN);
    if (standing.approval.hash !== this.record.hash) throw this.stop(step, "the approval is now for another revision", "Read the draft again before you publish it");
  }

  private take(step: PublishStep): Promise<void> {
    switch (step.kind) {
      case "parent":
      case "ticket":
        return this.open(step);
      case "child":
        return this.write(step, () => this.link(step, this.issueOf("parent"), this.issueOf(`ticket ${step.ticket}`)));
      case "blocked":
        return this.write(step, async () => void (await this.reached().tracker.addBlocker(this.issueOf(`ticket ${step.ticket}`), this.issueOf(`ticket ${step.by}`))));
      case "register":
        return this.write(step, async () => void (await this.reached().tracks.add(this.issueOf("parent"))));
      case "event":
        return this.write(step, () => this.tell(this.issueOf("parent")));
    }
  }

  /** A step that is safe to repeat and sends no text of the draft, so its error may be shown. */
  private async write(step: PublishStep, work: () => Promise<void>): Promise<void> {
    await this.start(step);
    try {
      await work();
    } catch (error) {
      throw this.stop(step, messageOf(error), "Settle that, then run publishing again; it goes on with this step");
    }
    try {
      await this.keep(this.deps.store.finishStep(this.id, { step: step.name }));
    } catch (error) {
      throw this.stop(step, `it was done, but Klyro could not record it: ${messageOf(error)}`, "Run publishing again; it does nothing twice");
    }
  }

  private async link(step: PublishStep, parent: TicketRef, ticket: TicketRef): Promise<void> {
    const { tracker } = this.reached();
    const { parent: current } = await tracker.readTicket(ticket);
    if (current === undefined) return tracker.linkTicket(parent, ticket);
    if (!sameTicket(current, parent)) throw new Error(`${formatTicketRef(ticket)} is under ${formatTicketRef(current)} already, not under ${formatTicketRef(parent)}; take it out there`);
  }

  private async tell(track: TicketRef): Promise<void> {
    const events = this.deps.publishing.events();
    if ((await events.read(track)).some(({ type, detail }) => type === EVENT && detail.includes(this.id))) return;
    const { number, content } = this.revision;
    const count = content.tickets.length;
    await events.append(track, [{ type: EVENT, detail: `draft ${this.id}, revision ${number}, was published as this track with ${count} ${count === 1 ? "ticket" : "tickets"}` }]);
  }

  /** Opens the step's issue, or finds the one an earlier attempt opened. */
  private async open(step: PublishStep): Promise<void> {
    const { tracker, issues } = this.reached();
    const issue = issues.find((plan) => plan.step.name === step.name);
    if (issue === undefined) throw this.stop(step, "Klyro has no text for its issue, so nothing was sent", "Report this as a fault in Klyro");
    const before = this.recorded(step.name);
    const found = before === undefined ? undefined : await this.find(issue, before);
    if (found !== undefined) return this.opened(step, found);
    const { store } = this.deps;
    await this.start(step, bodyHash(issue.body));
    const repo = parseRepo(issue.repository);
    let made: { readonly ref: TicketRef; readonly url: string };
    try {
      made = await (step.kind === "parent" ? tracker.createTrack(repo, issue.title, issue.body) : tracker.createUnlinked(repo, issue.title, issue.body));
    } catch (error) {
      // When the note itself fails, the step stays as started, and the next run looks and waits before it opens anything.
      if (error instanceof TicketWriteUnconfirmedError) {
        await this.keep(store.stepUnconfirmed(this.id, { step: step.name })).catch(() => {});
        throw this.wait(step, `the tracker did not say whether it opened the issue (${kindOf(error)}), so it may exist`, SETTLE_MS);
      }
      await this.keep(store.stepRefused(this.id, { step: step.name })).catch(() => {});
      // After an earlier attempt the step stays on record, and with it the parent's repository.
      const first = before === undefined;
      const elsewhere = first && step.kind === "parent" ? ", or name another repository of the draft for the parent issue" : "";
      const opened = first ? "nothing was opened" : "this attempt opened nothing, but an earlier one may have";
      throw this.stop(step, `opening the issue in ${issue.repository} failed (${kindOf(error)}), and ${opened}`, `Settle that${elsewhere}, then run publishing again`);
    }
    return this.opened(step, made);
  }

  /**
   * The issue an attempt with no recorded end opened; undefined when it surely
   * opened none and the step may be tried again. It stops the run when it
   * cannot tell. Only issues of the signed-in owner count.
   */
  private async find({ step, repository, body }: IssuePlan, before: PublishedStep): Promise<Pick<ListedTicket, "ref" | "url"> | undefined> {
    let listed: ListedTicket[];
    try {
      // Since 1970: a clock that was wrong at the attempt hides no issue.
      listed = await this.reached().tracker.listOpenBy(parseRepo(repository), this.record.target.owner, new Date(0).toISOString());
    } catch (error) {
      throw this.stop(step, `an earlier attempt may have opened the issue, and the open issues of ${repository} could not be read (${kindOf(error)})`, "Settle that, then run publishing again");
    }
    // An issue that moved between two pages of the list is still one.
    const all = [...new Map(listed.map((issue) => [ticketIdentity(issue.ref), issue])).values()];
    const marker = body.split("\n")[0];
    const marked = all.filter((issue) => issue.body.split(/\r?\n/)[0] === marker);
    const exact = marked.filter((issue) => bodyHash(issue.body) === before.bodyHash);
    const [only] = exact;
    if (marked.length > 1 || (marked.length === 1 && only === undefined)) {
      const close = names(marked.filter((issue) => issue !== only));
      const why = `${names(marked)} ${marked.length === 1 ? "has the marker of this step's issue and another text" : "all have the marker of this step's issue"}`;
      throw this.stop(step, why, `Close ${close}${only === undefined ? "" : ` and keep ${names([only])}`}, then run publishing again`);
    }
    if (only !== undefined) return only;
    const known = this.record.steps.flatMap(({ issue }) => (issue === undefined ? [] : [parseTicketRef(issue.key)]));
    const strange = all.filter((issue) => issue.body.includes(this.id) && !known.some((ref) => sameTicket(ref, issue.ref)));
    if (strange.length > 0) {
      const why = `an earlier attempt may have opened the issue, and ${names(strange)} ${strange.length === 1 ? "names" : "name"} this draft without being on its record`;
      throw this.stop(step, why, `Close ${names(strange)}, or take the draft's id out of the text, then run publishing again`);
    }
    const now = this.deps.clock.now();
    const learned = before.unconfirmedAt === undefined ? undefined : Date.parse(before.unconfirmedAt);
    if (learned === undefined || learned > now) {
      await this.keep(this.deps.store.stepUnconfirmed(this.id, { step: step.name })).catch((error: unknown) => {
        throw this.stop(step, `an earlier attempt may have opened the issue, and Klyro could not record that: ${messageOf(error)}`, "Settle that, then run publishing again");
      });
      throw this.wait(step, "an earlier attempt stopped before its answer, so the issue may still appear", SETTLE_MS);
    }
    const left = learned + SETTLE_MS - now;
    if (left > 0) throw this.wait(step, "an earlier attempt got no answer, so the issue may still appear", left);
    return undefined;
  }

  private async opened(step: PublishStep, { ref, url }: Pick<ListedTicket, "ref" | "url">): Promise<void> {
    const key = formatTicketRef(ref);
    try {
      await this.keep(this.deps.store.finishStep(this.id, { step: step.name, issue: { key, url } }));
    } catch (error) {
      throw this.stop(step, `the issue ${key} is open, but Klyro could not record it: ${messageOf(error)}`, "Run publishing again; it finds that issue and opens no second one");
    }
  }

  private async start(step: PublishStep, hash?: string): Promise<void> {
    try {
      await this.keep(this.deps.store.startStep(this.id, { step: step.name, ...(hash === undefined ? {} : { bodyHash: hash }) }));
    } catch (error) {
      throw this.stop(step, `Klyro could not record its start, so nothing was sent: ${messageOf(error)}`, "Settle that, then run publishing again");
    }
  }

  /** Waits for a write of the store and takes over the record it made. */
  private async keep(write: Promise<Draft>): Promise<void> {
    const { publishing } = await write;
    if (publishing !== undefined) this.record = publishing;
  }

  private issueOf(name: string): TicketRef {
    const key = this.recorded(name)?.issue?.key;
    // The store lets no step start before the ones it needs are done.
    if (key === undefined) throw new Error(`the step ${name} has no issue on record`);
    return parseTicketRef(key);
  }

  private reached(): Reach {
    if (this.reach === undefined) throw new Error("this step needs the tracker, and the track is registered already");
    return this.reach;
  }

  private wait(step: PublishStep, why: string, ms: number): PublishStoppedError {
    return this.stop(step, why, `Run publishing again in ${seconds(ms)}; it looks for the issue before it opens one`, ms);
  }

  private stop({ name }: PublishStep, why: string, next: string, waitMs?: number): PublishStoppedError {
    const at = this.steps.findIndex((step) => step.name === name) + 1;
    const keys = this.record.steps.flatMap(({ issue }) => (issue === undefined ? [] : [issue.key]));
    const opened = keys.length === 0 ? "No issue is on record yet" : `Issues opened so far: ${keys.join(", ")}`;
    return new PublishStoppedError(`publishing draft ${this.id} stopped at step ${at} of ${this.steps.length}, "${name}": ${why}. ${opened}. ${next}.`, name, waitMs);
  }
}

const names = (issues: ReadonlyArray<Pick<ListedTicket, "ref">>): string => issues.map(({ ref }) => formatTicketRef(ref)).join(", ");
