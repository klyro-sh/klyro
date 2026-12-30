/**
 * The code host contract: what every `CodeHost` (src/codehost/codehost.ts)
 * must answer, written only against that interface. A new code host implements
 * `CodeHost` and passes `codeHostContract`, run from its own test file with a
 * world that seeds tickets and changes and acts as other accounts would.
 * test/codehost-contract.test.ts holds both runs: GitHub's code host over a
 * faked GitHub, and the in-memory one of test/fake-codehost.ts.
 *
 * The suite covers every method of the interface.
 *
 * The contract itself sets rules that the interface's comments do not say:
 * - the error of a write the host refused holds the reason the host gave;
 * - a status description that is too long is cut to a beginning that ends with
 *   `…`, not refused;
 * - `findingThreads` leaves out a thread that has more comments than the host
 *   gives, as a later comment could change what the thread says;
 * - while a change's last commit is not its head, its combined checks read
 *   `pending` and its statuses are empty;
 * - of several rules on a branch, the highest number of approvals and of status
 *   checks counts, not the sum, and a part of the rules that cannot be read is
 *   reported in `classicUnreadable`, whatever its kind;
 * - logins are compared without letter case where the change's author is left
 *   out;
 * - a change's link is `changeUrl` of its ref, and a CI run's link is one that
 *   `changeRunUrl` accepts (src/refs.ts).
 *
 * A write that is sent once stands exactly once after its answer was lost, and
 * fails with a `ChangeWriteUnconfirmedError`. A world loses one answer only, so
 * a host that tries again succeeds, and fails the case. The writes a host may
 * repeat are not judged after a lost answer.
 *
 * Every case runs on a fresh world, on repo Zed/App. Tickets are #100 and up,
 * changes #110 and up.
 */
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
  ArtifactDownloadError,
  type CiJobRead,
  BaseMovedError,
  BranchExistsError,
  BranchNotFoundError,
  type ChangeCheck,
  type ChangeEdit,
  type ChangeThread,
  ChangeWriteUnconfirmedError,
  type ChecksState,
  type CodeHost,
  type FilesChange,
  type FindingComment,
  type HeadChecks,
  type LinkedPull,
  type ListedChange,
  OPEN_CHANGES,
  PUSH_RUNS,
  type ReviewDecision,
  type ReviewerVerdict,
  SAFE_ID,
} from "../src/codehost/codehost.js";
import type { PullFile } from "../src/pipeline/dependencies.js";
import { changeRunUrl, changeUrl, sameChange, type ChangeRef, type TicketRef } from "../src/refs.js";

/** A review a world puts on a change, as its reviewer would. */
export interface SeedReview {
  state: "APPROVED" | "CHANGES_REQUESTED";
  /** The commit the review was given on. */
  commit: string;
  /** The reviewer's login; null for a deleted account. */
  by: string | null;
  /** The reviewer has write access; true by default. */
  writer?: boolean | undefined;
  /** The reviewer is a bot; false by default. */
  bot?: boolean | undefined;
}

/** One review of a change's history. */
export interface SeedPastReview {
  by: string;
  /** false by default. */
  bot?: boolean | undefined;
  /** The reviewer has write access; true by default. */
  writer?: boolean | undefined;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
  commit: string;
  at: string;
  /** Its text; none by default. */
  text?: string | undefined;
  /** The host hides it; false by default. */
  hidden?: boolean | undefined;
}

/** A change a world puts in place, as another account or an earlier run would have left it. */
export interface SeedChange {
  closes: readonly TicketRef[];
  /** "open" by default. */
  state?: "open" | "closed" | "merged" | undefined;
  /** false by default. */
  draft?: boolean | undefined;
  /** The world's owner by default. */
  author?: string | undefined;
  /** `"a".repeat(40)` by default. */
  headSha?: string | undefined;
  /** `klyro/<n>` by default. */
  headRef?: string | undefined;
  /** The head branch is in a fork, not in the change's repo; false by default. */
  fork?: boolean | undefined;
  /** The host no longer names the repo its head is in; false by default. */
  headRepoGone?: boolean | undefined;
  /** Its author's account is deleted; false by default. */
  authorGone?: boolean | undefined;
  /** The world's own choice by default. */
  title?: string | undefined;
  /** When it was opened; the world's own choice by default. */
  createdAt?: string | undefined;
  /** "main" by default. */
  baseRef?: string | undefined;
  /** "main" by default. */
  defaultBranch?: string | undefined;
  /** "" by default. */
  body?: string | undefined;
  /** None by default. */
  files?: readonly PullFile[] | undefined;
  /** The head's combined checks; "none" by default. */
  checks?: ChecksState | undefined;
  /** The change's last commit; the head by default. */
  lastCommitSha?: string | undefined;
  /** When the last commit was made; not known by default. */
  lastCommitAt?: string | undefined;
  /** The signed-in account may merge the change past the branch rules; false by default. */
  viewerMayBypassRules?: boolean | undefined;
  /** Each reviewer's newest verdict; none by default. */
  reviews?: readonly SeedReview[] | undefined;
  /**
   * The host has more reviewers than one read of the verdicts takes: more with
   * write access, or more only among all of them. Neither by default.
   */
  moreReviewers?: "with-write-access" | "in-all" | undefined;
  /** The host's own review decision; "none" by default. */
  decision?: ReviewDecision | undefined;
  /** Every review the change got, oldest first, apart from `reviews`; none by default. */
  history?: readonly SeedPastReview[] | undefined;
}

/** One job of a seeded CI run. */
export interface CiJobSeed {
  name: string;
  status: string;
  conclusion: string | null;
  runnerName: string | null;
  steps: number;
}

/** A run of the repo's CI workflow, or of the one `workflow` names; a higher `id` is a newer run. */
export interface SeedCiRun {
  id: number;
  headSha: string;
  status: string;
  attempt: number;
  jobs: readonly CiJobSeed[];
  /** The jobs of its earlier attempts; none by default. */
  earlierJobs?: readonly CiJobSeed[] | undefined;
  workflow?: { id: number; name: string } | undefined;
  /** What started it, such as `push`. */
  event?: string | undefined;
  /** None by default. */
  conclusion?: string | undefined;
  /** The branch it ran on. */
  branch?: string | undefined;
  /** Its head is in a fork; false by default. */
  fork?: boolean | undefined;
  /** The host no longer names the repo its head is in; false by default. */
  headRepoGone?: boolean | undefined;
}

/** A rule that guards a branch. */
export interface SeedRule {
  needsChange: boolean;
  /** How many approvals it asks for; 0 by default. */
  approvals?: number | undefined;
  /** How many status checks must pass; 0 by default. */
  checks?: number | undefined;
  /** It lets only signed commits in; false by default. */
  signatures?: boolean | undefined;
  /** Somebody may skip it; false by default. */
  skippable?: boolean | undefined;
}

/** What guards a repo's default branch. */
export interface SeedProtection {
  rules: readonly SeedRule[];
  /** A part of the rules, none of those in `rules`, cannot be read; false by default. */
  partUnreadable?: boolean | undefined;
}

/** How a download fails: the host refuses it or no longer has it, it fails before the first byte, or it breaks off after the first piece. */
export type DownloadFailure = "refused" | "gone" | "not-started" | "broken-off";

/** What the host serves for a download. */
export interface SeedDownload {
  /** Its bytes, in the pieces the host serves. */
  pieces: readonly Uint8Array[];
  /** Everything after the first piece waits for `release`; false by default. */
  holdBack?: boolean | undefined;
  /** The host's answer or error holds `text`, and so does the download's address where the host has one. */
  fails?: { how: DownloadFailure; text: string } | undefined;
}

/** A job of a CI run with its log, which is `pieces`. */
export interface SeedJob extends SeedDownload, Omit<CiJobRead, "url"> {}

/** An artifact a CI run left. */
export interface SeedArtifact extends SeedDownload {
  id: number;
  name: string;
  /** false by default. */
  expired?: boolean | undefined;
}

/** Where the bytes of a seeded artifact or log come from. */
export interface ArtifactSource {
  /** Settles when the first piece was taken. */
  readonly firstTaken: Promise<void>;
  /** How many pieces were taken. */
  taken(): number;
  /** Lets the pieces that were held back go, and the source end. */
  release(): void;
}

/** The checks on a change's head, in the order the host holds them. */
export interface SeedChecks {
  checks: readonly ChangeCheck[];
  /** The host holds more checks than it gives; false by default. */
  more?: boolean | undefined;
}

/** A comment, in a review thread or in a change's conversation. */
export interface SeedComment {
  text: string;
  by: string;
  /** Its author is a bot; false by default. */
  bot?: boolean | undefined;
  /** When it was posted; the world's own choice by default. */
  at?: string | undefined;
}

/** A comment in a change's conversation; nobody edited it by default. */
export interface SeedConversationComment extends SeedComment {
  edited?: { by: string; bot: boolean; at: string } | undefined;
  /** The host hides it; false by default. */
  hidden?: boolean | undefined;
}

/** A review thread with its first comment. */
export interface SeedThread extends SeedComment {
  resolved: boolean;
  /** The world's own choice by default. */
  path?: string | undefined;
  /** None by default. */
  line?: number | undefined;
  /** The comments after the first, oldest first; none by default. */
  replies?: readonly SeedComment[] | undefined;
  /** The thread holds more comments than the host gives; false by default. */
  moreComments?: boolean | undefined;
}

/** A comment in a change's conversation, as the host holds it. */
export interface HeldComment {
  author: string;
  text: string;
  link: string;
}

/** A code host and the hooks that act on it from outside, as another account or an earlier run would. */
export interface CodeHostWorld {
  host: CodeHost;
  /** The login the host reads and writes with. */
  owner: string;
  seedTicket(key: string): TicketRef;
  seedChange(key: string, change: SeedChange): ChangeRef;
  setStatusAs(
    change: ChangeRef,
    sha: string,
    login: string,
    status: { context: string; state: "success" | "pending" | "failure" | "error"; description: string },
  ): void;
  /** Required when `host.ciJobs`, `host.headRuns` or a re-run is defined. */
  seedCiRun?(change: ChangeRef, run: SeedCiRun): void;
  /** Puts an artifact in a run of the ticket's repo. Required when `host.ciArtifacts` or `host.downloadCiArtifact` is defined. */
  seedArtifact?(at: TicketRef, runId: number, artifact: SeedArtifact): ArtifactSource;
  /** Puts a job in the change's repo, apart from the runs of `seedCiRun`. Required when `host.ciJob` or `host.ciJobLog` is defined. */
  seedJob?(change: ChangeRef, job: SeedJob): ArtifactSource;
  /** Names the default branch of the ticket's repo; "main" until then. */
  setDefaultBranch(at: TicketRef, branch: string): void;
  /** Puts these rules, and no others, on the default branch of the ticket's repo. */
  protect(at: TicketRef, protection: SeedProtection): void;
  /** From now on the host cannot read which changes close the ticket. */
  hideChangesOf(ticket: TicketRef): void;
  /** Adds a review to the end of the change's history. */
  addReview(change: ChangeRef, review: SeedPastReview): void;
  /** Adds a comment to the end of the change's conversation. */
  addComment(change: ChangeRef, comment: SeedConversationComment): void;
  /** Puts a branch in the ticket's repo. */
  putBranch(at: TicketRef, branch: string): void;
  /** Moves the change's head to another commit, as a push would. */
  moveHead(change: ChangeRef, sha: string): void;
  titleOf(change: ChangeRef): string;
  /** The change's conversation comments, oldest first. */
  commentsOf(change: ChangeRef): readonly HeldComment[];
  setChecks(change: ChangeRef, seed: SeedChecks): void;
  /** Adds a review thread; its ids are the world's own, and a case reads them from the host. */
  addThread(change: ChangeRef, thread: SeedThread): void;
  /** The ids of the CI runs that were re-run, once per re-run, oldest first. Required when the host has a re-run. */
  reruns?(): readonly number[];
  /**
   * The host's next write takes effect, but its answer never arrives. Later calls are normal.
   * With `to`, the write is the one that makes the branch, or opens the change, of `openFilesChange`.
   */
  loseNextAnswer(to?: "branch" | "change"): void;
  /** The host's next write takes no effect, and the host's side gives `reason`. Later calls are normal. */
  refuseNextWrite(reason: string): void;
  /** Runs a call without waiting in real time for the pauses the host's client makes between tries. */
  skipWaits?<T>(call: () => Promise<T>): Promise<T>;
}

export interface CodeHostCase {
  readonly name: string;
  run(world: CodeHostWorld): Promise<void>;
}

const H = "a".repeat(40);
const B = "b".repeat(40);

/** The entry of `pulls` for `ref`; fails when there is none. */
function entry(pulls: readonly LinkedPull[], ref: ChangeRef): LinkedPull {
  const found = pulls.find((p) => sameChange(p.ref, ref));
  expect(found, `no entry for ${ref.key}`).toBeDefined();
  return found as LinkedPull;
}

/** Fails when the world lacks a hook that `method`, which the host has, needs. */
function needs(world: CodeHostWorld, method: keyof CodeHost, hooks: ReadonlyArray<"seedCiRun" | "reruns" | "seedArtifact" | "seedJob">): void {
  for (const hook of hooks) expect(world[hook], `a host with ${method} needs a world with ${hook}`).toBeDefined();
}

/** What a call resolves with; fails the case when it is rejected. */
async function given<T>(call: Promise<T>): Promise<T> {
  return call.catch((error: unknown) => expect.fail(`the call was rejected: ${String(error)}`));
}

/** The error a call is rejected with; fails when it resolves. */
async function failureOf(world: CodeHostWorld, call: () => Promise<unknown>): Promise<Error> {
  const settle = () => call().then(() => ({ error: undefined, resolved: true }), (error: unknown) => ({ error, resolved: false }));
  const { error, resolved } = await (world.skipWaits === undefined ? settle() : world.skipWaits(settle));
  expect(resolved, "the call resolved").toBe(false);
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

/** The branch a case may open a change from. */
const NEW_BRANCH = "klyro/new";
const REASON = "the rules of this repo forbid it";

/** Two changes with review threads and CI runs, and a branch without a change: a write touches one thing here, and the rest stays. */
interface Scene {
  readonly ticket: TicketRef;
  readonly otherTicket: TicketRef;
  readonly change: ChangeRef;
  /** Never a draft. */
  readonly other: ChangeRef;
}

function seedScene(world: CodeHostWorld, { draft = false }: { readonly draft?: boolean | undefined } = {}): Scene {
  const ticket = world.seedTicket("Zed/App#100");
  const otherTicket = world.seedTicket("Zed/App#101");
  const change = world.seedChange("Zed/App#110", { closes: [ticket], draft, body: "One.\n\nCloses Zed/App#100" });
  const other = world.seedChange("Zed/App#111", { closes: [otherTicket], headSha: B, body: "Two.\n\nCloses Zed/App#101" });
  world.putBranch(ticket, NEW_BRANCH);
  world.addThread(change, { text: "first", by: "rita", resolved: false });
  world.addThread(change, { text: "second", by: "rita", resolved: false });
  world.addThread(change, { text: "settled", by: "sam", resolved: true });
  world.addThread(other, { text: "elsewhere", by: "rita", resolved: false });
  for (const id of [7, 9]) world.seedCiRun?.(change, { id, headSha: H, status: "completed", conclusion: "failure", attempt: 1, jobs: [] });
  return { ticket, otherTicket, change, other };
}

async function lookAt(world: CodeHostWorld, change: ChangeRef, ticket: TicketRef) {
  const { draft, author, headRef, statuses } = entry(await world.host.changesClosing(ticket), change);
  const { threads } = await world.host.reviewThreads(change);
  return { ...(await world.host.readChange(change)), title: world.titleOf(change), draft, author, headRef, statuses, threads, comments: world.commentsOf(change) };
}

/** Everything a write could have changed in the scene, copied, so that a later write does not change it. */
async function look(world: CodeHostWorld, scene: Scene) {
  const opened = [];
  for (const { ref, ...open } of await world.host.openChangesFrom(scene.ticket, NEW_BRANCH)) {
    opened.push({ ref, ...open, ...(await world.host.readChange(ref)), title: world.titleOf(ref) });
  }
  return structuredClone({
    change: await lookAt(world, scene.change, scene.ticket),
    other: await lookAt(world, scene.other, scene.otherTicket),
    opened,
    reruns: world.reruns?.() ?? [],
  });
}

type Look = Awaited<ReturnType<typeof look>>;

/** The thread whose first comment has this text; fails when there is none. */
function threadOf(threads: readonly ChangeThread[], text: string): ChangeThread & { readonly firstComment: string } {
  const found = threads.find((t) => t.comments[0]?.body === text);
  expect(found, `no thread that starts with "${text}"`).toBeDefined();
  const thread = found as ChangeThread;
  return { ...thread, firstComment: thread.comments[0]?.id ?? "" };
}

/** `before` with other values on the change. */
function changed(before: Look, fields: Record<string, unknown>): unknown {
  return { ...before, change: { ...before.change, ...fields } };
}

/** One write on the scene, and what the scene looks like once it stands. */
interface Write {
  readonly method: keyof CodeHost;
  /** The scene's change is a draft. */
  readonly draft?: boolean;
  /** For an optional method: fails when the host or the world lacks what belongs to it. */
  readonly requires?: (world: CodeHostWorld) => void;
  send(host: CodeHost, scene: Scene, before: Look): Promise<unknown>;
  done(before: Look, owner: string): unknown;
  /** Checks what the write resolved with. */
  gives?(result: unknown, after: Look): void;
}

const COMMENT = "Done: `a < b` & *c*.\n\n- first …\n";
const STATUS = { context: "klyro/review", state: "success", description: "no findings" } as const;
const NEW_BODY = "Three.\n\nCloses Zed/App#100";

/** The writes a host may repeat. */
const PLAIN_WRITES: readonly Write[] = [
  {
    method: "writeChangeBody",
    send: (host, { change }) => host.writeChangeBody(change, NEW_BODY),
    done: (before) => changed(before, { body: NEW_BODY }),
  },
  {
    method: "commentOnChange",
    send: (host, { change }) => host.commentOnChange(change, COMMENT),
    done: (before, owner) => changed(before, { comments: [{ author: owner, text: COMMENT, link: expect.any(String) }] }),
  },
  {
    method: "setStatus",
    send: (host, { change }) => host.setStatus(change, H, STATUS),
    done: (before, owner) => changed(before, { statuses: [{ ...STATUS, creator: owner }] }),
  },
  {
    method: "merge",
    send: (host, { change }) => host.merge(change, H),
    done: (before) => changed(before, { state: "merged" }),
  },
  {
    method: "rerunFailedJobs",
    requires: (world) => needs(world, "rerunFailedJobs", ["seedCiRun", "reruns"]),
    send: async (host, { change }) => host.rerunFailedJobs?.(change, 7),
    done: (before) => ({ ...before, reruns: [7] }),
  },
];

/** The writes a host sends once. */
const ONCE_WRITES: readonly Write[] = [
  {
    method: "openDraftChange",
    send: (host, { ticket }) => host.openDraftChange(ticket, { branch: NEW_BRANCH, title: "feat: three", body: NEW_BODY }),
    done: (before, owner) => ({
      ...before,
      opened: [
        {
          ref: expect.anything(),
          author: owner,
          draft: true,
          defaultBranch: "main",
          baseRef: "main",
          headSha: expect.any(String),
          state: "open",
          title: "feat: three",
          body: NEW_BODY,
        },
      ],
    }),
    gives: (result, after) => expect(after.opened.map((o) => sameChange(o.ref, result as ChangeRef))).toEqual([true]),
  },
  {
    method: "editChange",
    draft: true,
    send: (host, { change }) => host.editChange(change, { title: "feat: three", body: NEW_BODY }),
    done: (before) => changed(before, { title: "feat: three", body: NEW_BODY }),
  },
  {
    method: "markChangeReady",
    draft: true,
    send: (host, { change }) => host.markChangeReady(change),
    done: (before) => changed(before, { draft: false }),
  },
  {
    method: "commentOnChangeOnce",
    send: (host, { change }) => host.commentOnChangeOnce(change, COMMENT),
    done: (before, owner) => changed(before, { comments: [{ author: owner, text: COMMENT, link: expect.any(String) }] }),
    gives: (link, after) => {
      if (link !== undefined) expect(link).toBe(after.change.comments[0]?.link);
    },
  },
  {
    method: "replyToThreadOnce",
    send: (host, { change }, before) => host.replyToThreadOnce(change, threadOf(before.change.threads, "first").firstComment, COMMENT),
    done: (before, owner) =>
      changed(before, {
        threads: before.change.threads.map((t) =>
          t.id === threadOf(before.change.threads, "first").id ? { ...t, comments: [...t.comments, expect.objectContaining({ author: owner, body: COMMENT })] } : t,
        ),
      }),
    gives: (link, after) => {
      if (link !== undefined) expect(link).toBe(threadOf(after.change.threads, "first").comments.at(-1)?.url);
    },
  },
  {
    method: "resolveThreadOnce",
    send: (host, { change }, before) => host.resolveThreadOnce(change, threadOf(before.change.threads, "first").id),
    done: (before) =>
      changed(before, { threads: before.change.threads.map((t) => (t.id === threadOf(before.change.threads, "first").id ? { ...t, resolved: true } : t)) }),
  },
  {
    method: "rerunFailedJobsOnce",
    requires: (world) => {
      needs(world, "rerunFailedJobsOnce", ["seedCiRun", "reruns"]);
      expect(world.host.headRuns, "a host with rerunFailedJobsOnce needs headRuns").toBeDefined();
    },
    send: async (host, { change }) => host.rerunFailedJobsOnce?.(change, 7),
    done: (before) => ({ ...before, reruns: [7] }),
  },
];

/** A case of one write on a fresh scene; it returns at once when the host lacks the write's optional method. */
function writeCase(name: string, write: Write, run: (world: CodeHostWorld, scene: Scene, before: Look) => Promise<void>): CodeHostCase {
  return {
    name,
    async run(world) {
      if (write.requires !== undefined) {
        if (world.host[write.method] === undefined) return;
        write.requires(world);
      }
      const scene = seedScene(world, { draft: write.draft });
      await run(world, scene, await look(world, scene));
    },
  };
}

function doneCase(write: Write): CodeHostCase {
  return writeCase(write.method, write, async (world, scene, before) => {
    const result = await write.send(world.host, scene, before);
    const after = await look(world, scene);
    expect(after).toEqual(write.done(before, world.owner));
    write.gives?.(result, after);
  });
}

function lostCase(write: Write): CodeHostCase {
  return writeCase(`${write.method}: lost answer`, write, async (world, scene, before) => {
    world.loseNextAnswer();
    expect(await failureOf(world, () => write.send(world.host, scene, before))).toBeInstanceOf(ChangeWriteUnconfirmedError);
    expect(await look(world, scene)).toEqual(write.done(before, world.owner));
  });
}

function refusedCase(write: Write): CodeHostCase {
  return writeCase(`${write.method}: refused`, write, async (world, scene, before) => {
    world.refuseNextWrite(REASON);
    const error = await failureOf(world, () => write.send(world.host, scene, before));
    expect(error).not.toBeInstanceOf(ChangeWriteUnconfirmedError);
    expect(error.message).toContain(REASON);
    expect(await look(world, scene)).toEqual(before);
  });
}

/** A re-run that names the repo by a ticket, not by a change. */
function rerunByTicket(method: "rerunFailedJobs" | "rerunFailedJobsOnce"): CodeHostCase {
  const write = [...PLAIN_WRITES, ...ONCE_WRITES].find((w) => w.method === method) as Write;
  return writeCase(`${method}: by a ticket`, write, async (world, scene, before) => {
    await world.host[method]?.(scene.ticket, 9);
    expect(await look(world, scene)).toEqual({ ...before, reruns: [9] });
  });
}

const FILES_BRANCH = "version-1.4.0";
const FILES_CHANGE: FilesChange = {
  parent: H,
  branch: FILES_BRANCH,
  base: "main",
  files: [{ path: "package.json", text: '{ "version": "1.4.0" }\n' }, { path: "changes/version-1.4.0.md", text: "Ünïcode — kept.\n" }],
  message: "chore(release): set version 1.4.0",
  title: "chore: files",
  body: "Four.",
};

/** A case of `openFilesChange` on a fresh scene whose repo has `main` at H; it returns at once when the host lacks the method. */
function filesCase(name: string, run: (world: CodeHostWorld, open: (change?: Partial<FilesChange>, signal?: AbortSignal) => Promise<ChangeRef>, scene: Scene) => Promise<void>): CodeHostCase {
  return {
    name: `openFilesChange${name}`,
    async run(world) {
      if (world.host.openFilesChange === undefined) return;
      const scene = seedScene(world);
      world.putBranch(scene.ticket, "main");
      const before = await look(world, scene);
      await run(world, async (change = {}, signal = new AbortController().signal) => (await world.host.openFilesChange?.("Zed/App", { ...FILES_CHANGE, ...change }, signal)) as ChangeRef, scene);
      expect(await look(world, scene), "the rest of the repo").toEqual(before);
    },
  };
}

/** The open changes from the new branch. */
const fromFiles = async (world: CodeHostWorld) => (await world.host.openChanges("Zed/App")).changes.filter((c) => c.headRef === FILES_BRANCH);

/** Fails unless the host has the branch: it opens no other change from it then. */
async function hasFilesBranch(world: CodeHostWorld, open: () => Promise<ChangeRef>): Promise<void> {
  const error = await failureOf(world, open);
  expect(error).toBeInstanceOf(BranchExistsError);
  expect((error as BranchExistsError).branch).toBe(FILES_BRANCH);
}

const FILES_CASES: readonly CodeHostCase[] = [
  filesCase("", async (world, open) => {
    const ref = await given(open());
    expect(await fromFiles(world)).toEqual([
      { ref, draft: false, fork: false, author: world.owner, title: "chore: files", headRef: FILES_BRANCH, baseRef: "main", createdAt: expect.any(String) },
    ]);
    const { body, headSha, state } = await world.host.readChange(ref);
    expect({ body, state }).toEqual({ body: "Four.", state: "open" });
    expect(headSha).not.toBe(H);
    expect((await world.host.changeFiles(ref)).map((f) => f.filename).sort()).toEqual(["changes/version-1.4.0.md", "package.json"]);
  }),
  filesCase(": the branch is there", async (world, open, { ticket }) => {
    world.putBranch(ticket, FILES_BRANCH);
    await hasFilesBranch(world, open);
    expect(await fromFiles(world)).toEqual([]);
  }),
  filesCase(": the base moved", async (world, open, { ticket }) => {
    const moved = async () => {
      const error = await failureOf(world, () => open({ parent: B }));
      expect(error).toBeInstanceOf(BaseMovedError);
      expect((error as BaseMovedError).branch).toBe("main");
      expect(await fromFiles(world)).toEqual([]);
    };
    await moved();
    // Nothing was made, so the same call works for the commit the base is at.
    const ref = await given(open());
    expect((await fromFiles(world)).map((c) => c.ref)).toEqual([ref]);
    // The base counts first, also with the branch there.
    world.putBranch(ticket, "version-1.5.0");
    expect(await failureOf(world, () => open({ parent: B, branch: "version-1.5.0" }))).toBeInstanceOf(BaseMovedError);
  }),
  filesCase(": refused", async (world, open) => {
    world.refuseNextWrite(REASON);
    const error = await failureOf(world, open);
    expect(error).not.toBeInstanceOf(ChangeWriteUnconfirmedError);
    expect(error.message).toContain(REASON);
    expect(await fromFiles(world)).toEqual([]);
    await given(open());
  }),
  filesCase(": lost answer to the branch", async (world, open) => {
    world.loseNextAnswer("branch");
    expect(await failureOf(world, open)).toBeInstanceOf(ChangeWriteUnconfirmedError);
    expect(await fromFiles(world)).toEqual([]);
    await hasFilesBranch(world, open);
  }),
  filesCase(": lost answer to the change", async (world, open) => {
    world.loseNextAnswer("change");
    expect(await failureOf(world, open)).toBeInstanceOf(ChangeWriteUnconfirmedError);
    expect(await fromFiles(world)).toHaveLength(1);
  }),
  filesCase(": aborted", async (world, open) => {
    await failureOf(world, () => open({}, AbortSignal.abort()));
    expect(await fromFiles(world)).toEqual([]);
    await given(open());
  }),
];

const WRITE_CASES: readonly CodeHostCase[] = [
  ...FILES_CASES,
  ...PLAIN_WRITES.flatMap((w) => [doneCase(w), refusedCase(w)]),
  ...ONCE_WRITES.flatMap((w) => [doneCase(w), lostCase(w), refusedCase(w)]),
  rerunByTicket("rerunFailedJobs"),
  rerunByTicket("rerunFailedJobsOnce"),
  {
    name: "setStatus: newest per context, on its commit",
    async run(world) {
      const scene = seedScene(world);
      const before = await look(world, scene);
      await world.host.setStatus(scene.change, H, { ...STATUS, state: "pending", description: "running" });
      await world.host.setStatus(scene.change, H, STATUS);
      await world.host.setStatus(scene.change, "c".repeat(40), { context: "klyro/proof", state: "failure", description: "on another commit" });
      expect(await look(world, scene)).toEqual(changed(before, { statuses: [{ ...STATUS, creator: world.owner }] }));
    },
  },
  {
    name: "setStatus: long description",
    async run(world) {
      const scene = seedScene(world);
      const long = Array.from({ length: 100 }, (_, i) => `${String(i).padStart(4, "0")} `).join("");
      expect(long).toHaveLength(500);
      await world.host.setStatus(scene.change, H, { ...STATUS, description: long });
      const statuses = (await look(world, scene)).change.statuses;
      expect(statuses).toEqual([{ ...STATUS, creator: world.owner, description: expect.any(String) }]);
      const shown = statuses[0]?.description ?? "";
      if (shown === long) return;
      expect(shown.endsWith("…"), "a cut description ends with …").toBe(true);
      expect(shown.length).toBeGreaterThan(1);
      expect(long.startsWith(shown.slice(0, -1)), "a cut description is a beginning of the text").toBe(true);
    },
  },
  {
    name: "merge: moved head",
    async run(world) {
      const scene = seedScene(world);
      world.moveHead(scene.change, "d".repeat(40));
      const before = await look(world, scene);
      expect(before.change.headSha).toBe("d".repeat(40));
      await failureOf(world, () => world.host.merge(scene.change, H));
      expect(await look(world, scene)).toEqual(before);
      expect(before.change.state).toBe("open");
    },
  },
  {
    name: "openDraftChange: no such branch",
    async run(world) {
      const scene = seedScene(world);
      const before = await look(world, scene);
      const error = await failureOf(world, () => world.host.openDraftChange(scene.ticket, { branch: "klyro/gone", title: "feat: three", body: NEW_BODY }));
      expect(error).toBeInstanceOf(BranchNotFoundError);
      expect((error as BranchNotFoundError).branch).toBe("klyro/gone");
      expect(await world.host.openChangesFrom(scene.ticket, "klyro/gone")).toEqual([]);
      expect(await look(world, scene)).toEqual(before);
    },
  },
  {
    name: "editChange: only what it is given",
    async run(world) {
      const scene = seedScene(world, { draft: true });
      // Every body closes both tickets: a host may read what a change closes from its body.
      const closing = "Closes Zed/App#100\nCloses Zed/App#101";
      const edits: readonly ChangeEdit[] = [
        { title: "feat: title alone" },
        { body: `Body alone.\n\n${closing}` },
        { title: "feat: both", body: `Both.\n\n${closing}` },
      ];
      for (const edit of edits) {
        const before = await look(world, scene);
        await world.host.editChange(scene.change, edit);
        const between = await look(world, scene);
        expect(between, "on a draft").toEqual({ ...before, change: { ...before.change, ...edit } });
        await world.host.editChange(scene.other, edit);
        expect(await look(world, scene), "on a ready change").toEqual({ ...between, other: { ...between.other, ...edit } });
      }
    },
  },
];

const READ_CASES: readonly CodeHostCase[] = [
  {
    name: "openChangesFrom",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const headRef = "klyro/100";
      const c110 = world.seedChange("Zed/App#110", { closes: [t100], headRef, draft: true });
      const c111 = world.seedChange("Zed/App#111", { closes: [t100], headRef, author: "mallory" });
      world.seedChange("Zed/App#112", { closes: [t100], headRef, state: "closed" });
      world.seedChange("Zed/App#113", { closes: [t100], headRef, state: "merged" });
      world.seedChange("Zed/App#114", { closes: [t100], headRef: "klyro/1000" });
      world.seedChange("Zed/App#115", { closes: [t100], headRef, author: "mallory", fork: true });
      const open = await world.host.openChangesFrom(t100, headRef);
      expect(open).toHaveLength(2);
      const of = (ref: ChangeRef) => open.find((o) => sameChange(o.ref, ref));
      expect(of(c110)).toMatchObject({ author: world.owner, draft: true, defaultBranch: "main" });
      expect(of(c111)).toMatchObject({ author: "mallory", draft: false, defaultBranch: "main" });
    },
  },
  {
    name: "openChanges",
    async run(world) {
      world.seedTicket("Zed/App#100");
      const at = (minute: number) => `2026-12-10T10:0${minute}:00Z`;
      const seed = (n: number, minute: number, fields: Partial<SeedChange> = {}, repo = "Zed/App") =>
        world.seedChange(`${repo}#${n}`, { closes: [], headRef: "klyro/7", title: `Change ${n}`, createdAt: at(minute), ...fields });
      const own = seed(110, 2, { baseRef: "next" });
      const draft = seed(111, 5, { draft: true });
      const fork = seed(112, 1, { fork: true, author: "mallory" });
      const gone = seed(113, 4, { headRepoGone: true, author: "mallory" });
      const noAuthor = seed(114, 3, { authorGone: true });
      seed(115, 6, { state: "closed" });
      seed(116, 7, { state: "merged" });
      seed(117, 8, {}, "Zed/Other");
      const read = await world.host.openChanges("Zed/App");
      const usual = { draft: false, fork: false, author: world.owner, headRef: "klyro/7", baseRef: "main" };
      expect(read).toEqual({
        changes: [
          { ...usual, ref: draft, title: "Change 111", createdAt: at(5), draft: true },
          { ...usual, ref: gone, title: "Change 113", createdAt: at(4), fork: true, author: "mallory" },
          { ...usual, ref: noAuthor, title: "Change 114", createdAt: at(3), author: "" },
          { ...usual, ref: own, title: "Change 110", createdAt: at(2), baseRef: "next" },
          { ...usual, ref: fork, title: "Change 112", createdAt: at(1), fork: true, author: "mallory" },
        ],
        truncated: false,
      });
    },
  },
  {
    name: "changeOrigin",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const seed = (n: number, fields: Partial<SeedChange> = {}) => world.seedChange(`Zed/App#${n}`, { closes: [], headRef: "fix/x", headSha: B, ...fields });
      // The title comes as the host has it: whoever shows it escapes it.
      const title = "feat: a\u001b[2J title";
      const usual = { title, state: "open", author: world.owner, head: "own", headRef: "fix/x", headSha: B, baseRef: "main", defaultBranch: "main", draft: false, triageMark: false, askBeforeMerge: false };
      const cases: Array<[Partial<SeedChange>, object]> = [
        [{}, {}],
        [{ draft: true }, { draft: true }],
        [{ state: "closed" }, { state: "closed" }],
        [{ state: "merged" }, { state: "merged" }],
        [{ author: "mallory", fork: true }, { author: "mallory", head: "fork" }],
        [{ headRepoGone: true }, { head: "gone" }],
        [{ baseRef: "next" }, { baseRef: "next" }],
      ];
      for (const [i, [fields, expected]] of cases.entries()) expect(await world.host.changeOrigin(seed(110 + i, { title, ...fields }))).toEqual({ ...usual, ...expected });
      // What it closes comes only when asked for, with the count.
      const t101 = world.seedTicket("Zed/App#101");
      const closing = seed(131, { closes: [t100, t101] });
      expect((await world.host.changeOrigin(closing))?.closes).toBeUndefined();
      expect((await world.host.changeOrigin(closing, { closes: true }))?.closes).toEqual({ tickets: [t100, t101], count: 2 });
      expect((await world.host.changeOrigin(seed(132), { closes: true }))?.closes).toEqual({ tickets: [], count: 0 });
      const noAuthor = seed(130, { authorGone: true });
      await expect(world.host.changeOrigin(noAuthor)).rejects.toThrow();
      // Another number of the repo, that of a ticket.
      expect(await world.host.changeOrigin({ ...noAuthor, key: t100.key })).toBeUndefined();
    },
  },
  {
    name: "changeInFull",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const change = world.seedChange("Zed/App#110", { closes: [t100], headSha: B });
      expect(await world.host.changeInFull(change)).toEqual((await world.host.changesClosing(t100))[0]);
      await expect(world.host.changeInFull({ ...change, key: "Zed/App#199" })).rejects.toThrow();
    },
  },
  {
    name: "markTriageChange",
    async run(world) {
      const c110 = world.seedChange("Zed/App#110", { closes: [] });
      const c111 = world.seedChange("Zed/App#111", { closes: [] });
      const marked = async (ref: ChangeRef) => (await world.host.changeOrigin(ref))?.triageMark;
      world.refuseNextWrite("no such right");
      await expect(world.host.markTriageChange(c110)).rejects.toThrow("no such right");
      expect(await marked(c110)).toBe(false);
      await world.host.markTriageChange(c110);
      await world.host.markTriageChange(c110);
      expect(await marked(c110)).toBe(true);
      expect(await marked(c111)).toBe(false);
    },
  },
  {
    name: "openChanges: more than it gives",
    async run(world) {
      world.seedTicket("Zed/App#100");
      const seed = (i: number) => world.seedChange(`Zed/App#${110 + i}`, { closes: [], createdAt: new Date(Date.UTC(2026, 11, 10, 10, i)).toISOString() });
      const refs = Array.from({ length: OPEN_CHANGES }, (_, i) => seed(i));
      const all = await world.host.openChanges("Zed/App");
      expect(all.truncated).toBe(false);
      expect(all.changes.map((c) => c.ref)).toEqual([...refs].reverse());
      const newest = seed(OPEN_CHANGES);
      const cut = await world.host.openChanges("Zed/App");
      expect(cut.truncated).toBe(true);
      expect(cut.changes.map((c) => c.ref)).toEqual([newest, ...refs.slice(1).reverse()]);
    },
  },
  {
    name: "changeChecks",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100] });
      const c111 = world.seedChange("Zed/App#111", { closes: [t100] });
      const link = "https://ci.example/1";
      world.setChecks(c110, {
        checks: [
          { name: "docs", state: "skipped", url: link },
          { name: "unit", state: "success", url: link },
          { name: "smoke", state: "pending", url: link },
          { name: "types", state: "failure", url: link },
          { name: "build", state: "success", url: "http://ci.example/2" },
          { name: "audit", state: "pending", url: "" },
          { name: "lint", state: "failure", url: link },
          { name: "bench", state: "skipped", url: link },
        ],
      });
      expect(await world.host.changeChecks(c110)).toEqual({
        headSha: H,
        stale: false,
        truncated: false,
        checks: [
          { name: "lint", state: "failure", url: link },
          { name: "types", state: "failure", url: link },
          { name: "audit", state: "pending", url: "" },
          { name: "smoke", state: "pending", url: link },
          { name: "build", state: "success", url: "" },
          { name: "unit", state: "success", url: link },
          { name: "bench", state: "skipped", url: link },
          { name: "docs", state: "skipped", url: link },
        ],
      });
      expect(await world.host.changeChecks(c111)).toEqual({ headSha: H, stale: false, truncated: false, checks: [] });
    },
  },
  {
    name: "changeChecks: more than it gives",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100] });
      world.setChecks(c110, { checks: [{ name: "unit", state: "success", url: "" }], more: true });
      const read = await world.host.changeChecks(c110);
      expect(read.truncated).toBe(true);
      expect(read.checks).toEqual([{ name: "unit", state: "success", url: "" }]);
    },
  },
  {
    name: "changeChecks: stale head",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100], lastCommitSha: B });
      world.setChecks(c110, { checks: [{ name: "unit", state: "success", url: "" }] });
      const read = await world.host.changeChecks(c110);
      expect(read.headSha).toBe(H);
      expect(read.stale).toBe(true);
      expect(read.checks).toEqual([]);
    },
  },
  {
    name: "headRuns",
    async run(world) {
      if (world.host.headRuns === undefined) return;
      needs(world, "headRuns", ["seedCiRun"]);
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100] });
      const ci = { id: 1, name: "CI" };
      const push = { headSha: H, status: "completed", conclusion: "success", attempt: 1, event: "push", branch: "klyro/110", jobs: [] };
      world.seedCiRun?.(c110, { ...push, id: 7, workflow: ci, conclusion: "failure", attempt: 2 });
      world.seedCiRun?.(c110, { ...push, id: 8, workflow: { id: 2, name: "CI" }, event: "pull_request" });
      world.seedCiRun?.(c110, { ...push, id: 9, workflow: ci, status: "in_progress", conclusion: undefined });
      world.seedCiRun?.(c110, { ...push, id: 10, workflow: ci, headSha: B });
      world.seedCiRun?.(c110, { ...push, id: 11, workflow: ci, fork: true });
      const runs = [...(await world.host.headRuns(c110, H))].sort((a, b) => a.id - b.id);
      expect(runs.map(({ url: _url, runNumber: _runNumber, ...run }) => run)).toEqual([
        { id: 7, workflowId: 1, workflow: "CI", event: "push", headBranch: "klyro/110", status: "completed", conclusion: "failure", attempt: 2 },
        { id: 8, workflowId: 2, workflow: "CI", event: "pull_request", headBranch: "klyro/110", status: "completed", conclusion: "success", attempt: 1 },
        { id: 9, workflowId: 1, workflow: "CI", event: "push", headBranch: "klyro/110", status: "in_progress", conclusion: null, attempt: 1 },
      ]);
      expect(runs[2]?.runNumber, "run numbers count up within a workflow").toBeGreaterThan(runs[0]?.runNumber ?? Number.NaN);
      for (const run of runs) expect(changeRunUrl(c110, run.url)).toBe(run.url);
    },
  },
];

/** The time of a minute on the day the cases play. */
const at = (minute: number): string => `2026-12-01T10:${String(minute).padStart(2, "0")}:00Z`;

const REVIEW_CASES: readonly CodeHostCase[] = [
  {
    name: "readReview: state, head, decision and checks",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const seeds: ReadonlyArray<{ state: LinkedPull["state"]; headSha: string; decision?: ReviewDecision; checks: HeadChecks }> = [
        { state: "open", headSha: H, decision: "approved", checks: "success" },
        { state: "closed", headSha: B, decision: "changes_requested", checks: "failure" },
        { state: "merged", headSha: H, decision: "review_required", checks: "pending" },
        { state: "open", headSha: B, checks: "none" },
      ];
      for (const [i, seed] of seeds.entries()) {
        const change = world.seedChange(`Zed/App#${110 + i}`, { closes: [t100], ...seed });
        const read = await world.host.readReview(change);
        expect(read).toEqual({ decision: "none", ...seed, reviews: [], reviewerComments: [] });
        expect(read).not.toHaveProperty("authorCommentedAt");
      }
    },
  },
  {
    name: "readReview: stale head",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100], checks: "success", lastCommitSha: B });
      const read = await world.host.readReview(c110);
      expect(read.headSha).toBe(H);
      expect(read.checks).toBe("pending");
    },
  },
  {
    name: "readReview: every review but the author's, oldest first",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", {
        closes: [t100],
        author: "mallory",
        history: [
          { by: "rita", state: "CHANGES_REQUESTED", commit: B, at: at(1) },
          { by: "mallory", state: "COMMENTED", commit: H, at: at(2) },
          { by: "sam", state: "COMMENTED", commit: H, at: at(3) },
          { by: "Mallory", state: "COMMENTED", commit: H, at: at(4) },
          { by: "rita", state: "APPROVED", commit: H, at: at(5) },
        ],
      });
      const { reviews } = await world.host.readReview(c110);
      expect(reviews.map(({ id: _id, ...review }) => review)).toEqual([
        { author: "rita", state: "CHANGES_REQUESTED", commit: B, submittedAt: at(1) },
        { author: "sam", state: "COMMENTED", commit: H, submittedAt: at(3) },
        { author: "rita", state: "APPROVED", commit: H, submittedAt: at(5) },
      ]);
    },
  },
  {
    name: "readReview: a review keeps its id",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const review = { by: "rita", state: "COMMENTED", commit: H, at: at(1) } as const;
      const c110 = world.seedChange("Zed/App#110", { closes: [t100], history: [review, { ...review, at: at(2) }] });
      const ids = async () => (await world.host.readReview(c110)).reviews.map((r) => r.id);
      const first = await ids();
      expect(first).toHaveLength(2);
      for (const id of first) expect(id).not.toBe("");
      expect(await ids()).toEqual(first);
      world.addReview(c110, { ...review, at: at(3) });
      const later = await ids();
      expect(later.slice(0, 2)).toEqual(first);
      expect(later).toHaveLength(3);
      expect(new Set(later).size, "each review has an id of its own").toBe(3);
    },
  },
  {
    name: "readReview: the author's newest comment",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100], author: "mallory" });
      const c111 = world.seedChange("Zed/App#111", { closes: [t100], author: "mallory" });
      world.addComment(c110, { by: "mallory", text: "one", at: at(1) });
      world.addComment(c110, { by: "mallory", text: "two", at: at(2) });
      world.addComment(c110, { by: "rita", text: "three", at: at(3) });
      world.addComment(c111, { by: "rita", text: "four", at: at(4) });
      expect((await world.host.readReview(c110)).authorCommentedAt).toBe(at(2));
      expect(await world.host.readReview(c111)).not.toHaveProperty("authorCommentedAt");
    },
  },
  {
    name: "readReview: the comments of reviewers with write access",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", {
        closes: [t100],
        author: "mallory",
        history: [
          { by: "review-bee", bot: true, state: "COMMENTED", commit: B, at: at(1) },
          { by: "nora", writer: false, state: "COMMENTED", commit: H, at: at(1) },
          { by: "mallory", state: "COMMENTED", commit: H, at: at(1) },
        ],
      });
      world.addComment(c110, { by: "review-bee", bot: true, text: "summary", at: at(2) });
      // No write access, no review, the change's author, and a person with the bot's login.
      world.addComment(c110, { by: "nora", text: "summary", at: at(3) });
      world.addComment(c110, { by: "rita", text: "summary", at: at(4) });
      world.addComment(c110, { by: "mallory", text: "summary", at: at(5) });
      world.addComment(c110, { by: "review-bee", text: "summary", at: at(6) });
      const first = (await world.host.readReview(c110)).reviewerComments;
      expect(first).toEqual([{ id: expect.stringMatching(/./), author: "review-bee", at: at(2) }]);
      world.addComment(c110, { by: "review-bee", bot: true, text: "again", at: at(7), edited: { by: "review-bee", bot: true, at: at(9) } });
      const { reviewerComments } = await world.host.readReview(c110);
      expect(reviewerComments).toEqual([first[0], { id: expect.stringMatching(/./), author: "review-bee", at: at(9) }]);
      expect(reviewerComments[1]?.id).not.toBe(first[0]?.id);
    },
  },
  {
    name: "findingThreads: author, head and its time",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100], author: "mallory", headSha: B, lastCommitAt: at(1) });
      expect(await world.host.findingThreads(c110)).toEqual({ author: "mallory", headSha: B, headCommittedAt: at(1), changesReviews: [], changesOrDismissed: [], threads: [], comments: [], moreComments: false, viewerMayBypassRules: false });
      const c111 = world.seedChange("Zed/App#111", { closes: [t100], viewerMayBypassRules: true });
      expect((await world.host.findingThreads(c111)).viewerMayBypassRules).toBe(true);
    },
  },
  {
    name: "findingThreads: stale head",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100], lastCommitSha: B, lastCommitAt: at(1) });
      const read = await world.host.findingThreads(c110);
      expect(read.headSha).toBe(H);
      expect(read).not.toHaveProperty("headCommittedAt");
    },
  },
  {
    name: "findingThreads: reviews that ask for changes",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", {
        closes: [t100],
        history: [
          { by: "review-bee", bot: true, state: "CHANGES_REQUESTED", commit: B, at: at(1) },
          { by: "sam", state: "COMMENTED", commit: H, at: at(2) },
          { by: "rita", state: "CHANGES_REQUESTED", commit: H, at: at(3) },
          { by: "nora", state: "APPROVED", commit: H, at: at(4) },
          { by: "other-bee", bot: true, state: "DISMISSED", commit: B, at: at(5) },
        ],
      });
      const read = await world.host.findingThreads(c110);
      const standing = [
        { author: "review-bee", bot: true, commit: B, at: at(1) },
        { author: "rita", bot: false, commit: H, at: at(3) },
      ];
      expect(read.changesReviews).toEqual(standing);
      expect(read.changesOrDismissed).toEqual([...standing, { author: "other-bee", bot: true, commit: B, at: at(5) }]);
    },
  },
  {
    name: "findingThreads: threads",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100] });
      world.addThread(c110, {
        text: "first",
        by: "review-bee",
        bot: true,
        at: at(1),
        resolved: false,
        path: "src/b.ts",
        line: 12,
        replies: [
          { text: "why?", by: "sam", at: at(2) },
          { text: "because", by: "review-bee", bot: true, at: at(3) },
        ],
      });
      world.addThread(c110, { text: "settled", by: "rita", at: at(4), resolved: true, path: "src/c.ts" });
      const { threads } = await world.host.findingThreads(c110);
      expect(threads).toHaveLength(2);
      const starting = (text: string) => threads.find((t) => t.comments[0]?.body === text);
      const [first, settled] = [starting("first"), starting("settled")];
      expect(first).toEqual({
        id: expect.any(String),
        path: "src/b.ts",
        line: 12,
        comments: [
          { author: "review-bee", bot: true, body: "first", at: at(1) },
          { author: "sam", bot: false, body: "why?", at: at(2) },
          { author: "review-bee", bot: true, body: "because", at: at(3) },
        ],
      });
      expect(settled).toEqual({ id: expect.any(String), path: "src/c.ts", comments: [{ author: "rita", bot: false, body: "settled", at: at(4) }] });
      const shown = (await world.host.reviewThreads(c110)).threads;
      expect(first?.id).toBe(threadOf(shown, "first").id);
      expect(settled?.id).toBe(threadOf(shown, "settled").id);
      expect(first?.id).not.toBe(settled?.id);
      for (const t of threads) expect(t.id).toMatch(SAFE_ID);
    },
  },
  {
    name: "findingThreads: a thread with more comments than the host gives",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100] });
      world.addThread(c110, { text: "long", by: "rita", resolved: false, moreComments: true });
      world.addThread(c110, { text: "short", by: "rita", resolved: false });
      expect((await world.host.findingThreads(c110)).threads.map((t) => t.comments.map((c) => c.body))).toEqual([["short"]]);
    },
  },
  {
    name: "findingThreads: conversation",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100] });
      world.addComment(c110, { by: "review-bee", bot: true, text: "summary", at: at(1), edited: { by: "review-bee", bot: true, at: at(5) } });
      world.addComment(c110, { by: "rita", text: "plain", at: at(2) });
      world.addComment(c110, { by: "review-bee", bot: true, text: "touched", at: at(3), edited: { by: "sam", bot: false, at: at(6) } });
      const { comments } = await world.host.findingThreads(c110);
      const expected: FindingComment[] = [
        { author: "review-bee", bot: true, body: "summary", at: at(1), editedAt: at(5), editedBy: "review-bee", editedByBot: true },
        { author: "rita", bot: false, body: "plain", at: at(2) },
        { author: "review-bee", bot: true, body: "touched", at: at(3), editedAt: at(6), editedBy: "sam", editedByBot: false },
      ];
      expect(comments).toEqual(expected);
      for (const field of ["editedAt", "editedBy", "editedByBot"]) expect(comments[1]).not.toHaveProperty(field);
      for (let n = 4; n <= 100; n += 1) world.addComment(c110, { by: "rita", text: `${n}`, at: at(7) });
      const full = await world.host.findingThreads(c110);
      expect([full.comments.length, full.moreComments]).toEqual([100, false]);
      world.addComment(c110, { by: "rita", text: "one more", at: at(8) });
      const cut = await world.host.findingThreads(c110);
      expect([cut.comments.length, cut.moreComments]).toEqual([100, true]);
    },
  },
  {
    name: "changeComments: nothing said",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      for (const [i, state] of (["open", "closed", "merged"] as const).entries()) {
        const change = world.seedChange(`Zed/App#${110 + i}`, { closes: [t100], state });
        expect(await world.host.changeComments(change)).toEqual({ state, comments: [], reviews: [] });
      }
    },
  },
  {
    name: "changeComments: conversation",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100] });
      const c111 = world.seedChange("Zed/App#111", { closes: [t100] });
      world.addComment(c110, { by: "review-bee", bot: true, text: "summary\n\n- one", at: at(1) });
      world.addComment(c110, { by: "rita", text: "off topic", at: at(2), hidden: true });
      world.addComment(c110, { by: "sam", text: "plain", at: at(3), edited: { by: "review-bee", bot: true, at: at(5) } });
      world.addComment(c111, { by: "sam", text: "elsewhere", at: at(4) });
      world.addThread(c110, { text: "in a thread", by: "rita", resolved: false });
      const { comments, reviews } = await world.host.changeComments(c110);
      const said = { id: expect.stringMatching(/^[1-9][0-9]*$/), url: expect.stringMatching(/^https:\/\//) };
      expect(comments).toEqual([
        { ...said, author: "review-bee", bot: true, body: "summary\n\n- one", at: at(1), hidden: false },
        { ...said, author: "rita", bot: false, body: "off topic", at: at(2), hidden: true },
        { ...said, author: "sam", bot: false, body: "plain", at: at(3), hidden: false, editedAt: at(5), editedBy: "review-bee", editedByBot: true },
      ]);
      expect(new Set(comments.map((c) => c.id)).size).toBe(3);
      expect(reviews).toEqual([]);
    },
  },
  {
    name: "changeComments: reviews with and without a text",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", {
        closes: [t100],
        history: [
          { by: "review-bee", bot: true, state: "CHANGES_REQUESTED", commit: B, at: at(1), text: "Two findings." },
          { by: "rita", state: "COMMENTED", commit: H, at: at(2) },
          { by: "rita", state: "COMMENTED", commit: H, at: at(3), text: " \n\t" },
          { by: "sam", state: "COMMENTED", commit: H, at: at(4), text: "Old.", hidden: true },
        ],
      });
      world.addReview(c110, { by: "rita", state: "APPROVED", commit: H, at: at(5), text: " Good.\n" });
      const { comments, reviews } = await world.host.changeComments(c110);
      const said = { id: expect.stringMatching(/^[1-9][0-9]*$/), url: expect.stringMatching(/^https:\/\//) };
      expect(reviews).toEqual([
        { ...said, author: "review-bee", bot: true, state: "changes_requested", body: "Two findings.", at: at(1), hidden: false },
        { ...said, author: "sam", bot: false, state: "commented", body: "Old.", at: at(4), hidden: true },
        { ...said, author: "rita", bot: false, state: "approved", body: " Good.\n", at: at(5), hidden: false },
      ]);
      expect(comments).toEqual([]);
    },
  },
];

/** A repo whose default branch is `trunk`, and what a host says guards it once these rules do. */
function protectionReader(world: CodeHostWorld) {
  const repo = world.seedTicket("Zed/App#100");
  world.setDefaultBranch(repo, "trunk");
  return async (protection: SeedProtection) => {
    world.protect(repo, protection);
    const read = await given(world.host.branchProtection("Zed", "App"));
    expect(read).toMatchObject({ repo: "Zed/App", branch: "trunk" });
    return read;
  };
}

const PROTECTION_CASES: readonly CodeHostCase[] = [
  {
    name: "branchProtection: no rules",
    async run(world) {
      const read = await protectionReader(world)({ rules: [] });
      expect(read).toMatchObject({ requiresPullRequest: false, approvals: 0, statusChecks: 0 });
      expect(read.bypass ?? []).toEqual([]);
      expect(read.classicUnreadable).toBeUndefined();
    },
  },
  {
    name: "branchProtection: one rule",
    async run(world) {
      const read = await protectionReader(world)({ rules: [{ needsChange: true, approvals: 2, checks: 3 }] });
      expect(read).toMatchObject({ requiresPullRequest: true, approvals: 2, statusChecks: 3 });
      expect(read.classicUnreadable).toBeUndefined();
    },
  },
  {
    name: "branchProtection: the most approvals of two rules",
    async run(world) {
      const read = protectionReader(world);
      for (const [first, second] of [[2, 1], [1, 2]]) {
        const rules = [first, second].map((approvals) => ({ needsChange: true, approvals }));
        expect(await read({ rules }), `${first}, then ${second}`).toMatchObject({ requiresPullRequest: true, approvals: 2 });
      }
    },
  },
  {
    name: "branchProtection: a rule on checks alone",
    async run(world) {
      const read = protectionReader(world);
      const rule = { needsChange: false, checks: 3 };
      for (const rules of [[rule], [rule, rule]]) expect(await read({ rules })).toMatchObject({ requiresPullRequest: false, approvals: 0, statusChecks: 3 });
    },
  },
  {
    name: "branchProtection: who may skip a rule",
    async run(world) {
      const read = protectionReader(world);
      const rule = { needsChange: true, approvals: 1 };
      const open = { ...rule, skippable: true };
      for (const rules of [[open, rule], [rule, open]]) {
        const { bypass = [] } = await read({ rules });
        expect(bypass.length).toBeGreaterThan(0);
        for (const who of bypass) expect(who).not.toBe("");
      }
      expect((await read({ rules: [rule, rule] })).bypass ?? []).toEqual([]);
    },
  },
  {
    name: "branchProtection: a part that cannot be read",
    async run(world) {
      const read = await protectionReader(world)({ rules: [{ needsChange: true, approvals: 2, checks: 3 }], partUnreadable: true });
      expect(read).toMatchObject({ requiresPullRequest: true, approvals: 2, statusChecks: 3, classicUnreadable: expect.stringMatching(/\S/) });
    },
  },
  {
    name: "branchProtection: signed commits required",
    async run(world) {
      const read = protectionReader(world);
      const rule = { needsChange: true, approvals: 1 };
      const signed = { needsChange: false, signatures: true };
      for (const rules of [[signed], [signed, rule], [rule, signed]]) expect(await read({ rules })).toMatchObject({ signatures: "required" });
      // One rule that asks for them is enough, whatever the part that cannot be read says.
      expect(await read({ rules: [signed], partUnreadable: true })).toMatchObject({ signatures: "required" });
    },
  },
  {
    name: "branchProtection: signed commits not required",
    async run(world) {
      const read = protectionReader(world);
      const rule = { needsChange: true, approvals: 1 };
      for (const rules of [[], [rule], [rule, rule]]) expect(await read({ rules })).toMatchObject({ signatures: "not-required" });
    },
  },
  {
    name: "branchProtection: not known whether signed commits are required",
    async run(world) {
      const read = protectionReader(world);
      for (const rules of [[], [{ needsChange: true, approvals: 1 }]]) expect(await read({ rules, partUnreadable: true })).toMatchObject({ signatures: "not-known" });
    },
  },
];

/** The fields a list of changes gives, of a change read with more. */
function listed({ ref, url, state, draft, headSha, headRef, mergedAt, author, baseRef, defaultBranch }: LinkedPull): ListedChange {
  return { ref, url, state, draft, headSha, headRef, author, baseRef, defaultBranch, ...(mergedAt !== undefined ? { mergedAt } : {}) };
}

const byKey = (changes: readonly ListedChange[]) => [...changes].sort((a, b) => a.ref.key.localeCompare(b.ref.key));

const CLOSING_EACH_CASES: readonly CodeHostCase[] = [
  {
    name: "changesClosingEach",
    async run(world) {
      const [t100, t101, t102] = [100, 101, 102].map((n) => world.seedTicket(`Zed/App#${n}`)) as [TicketRef, TicketRef, TicketRef];
      world.seedChange("Zed/App#110", { closes: [t100], state: "closed" });
      world.seedChange("Zed/App#111", { closes: [t100], state: "merged", headSha: B });
      const c112 = world.seedChange("Zed/App#112", { closes: [t100], draft: true, author: "mallory", headRef: "klyro/100", baseRef: "dev" });
      const c113 = world.seedChange("Zed/App#113", { closes: [t102] });
      const tickets = [t102, t101, t100];
      const results = await given(world.host.changesClosingEach(tickets));
      const values = results.map((r) => (r.status === "fulfilled" ? r.value : expect.fail(`a ticket was not read: ${String(r.reason)}`)));
      expect(values.map((v) => v.length)).toEqual([1, 0, 3]);
      expect(values[0]?.[0]?.ref).toSatisfy((ref: ChangeRef) => sameChange(ref, c113));
      expect(values[2]?.map((c) => c.state === "open")).toEqual([true, false, false]);
      expect(values[2]?.[0]).toMatchObject({ state: "open", draft: true, headSha: H, headRef: "klyro/100", author: "mallory", baseRef: "dev", defaultBranch: "main" });
      expect(values[2]?.[0]?.ref).toSatisfy((ref: ChangeRef) => sameChange(ref, c112));
      for (const [i, ticket] of tickets.entries()) {
        expect(byKey(values[i] ?? [])).toEqual(byKey((await world.host.changesClosing(ticket)).map(listed)));
      }
    },
  },
  {
    name: "changesClosingEach: a ticket that cannot be read",
    async run(world) {
      const [t100, t101, t102] = [100, 101, 102].map((n) => world.seedTicket(`Zed/App#${n}`)) as [TicketRef, TicketRef, TicketRef];
      const c110 = world.seedChange("Zed/App#110", { closes: [t100] });
      world.seedChange("Zed/App#111", { closes: [t101] });
      const c112 = world.seedChange("Zed/App#112", { closes: [t102] });
      world.hideChangesOf(t101);
      const results = await given(world.host.changesClosingEach([t100, t101, t102]));
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
      expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(Error);
      for (const [i, change] of [[0, c110], [2, c112]] as const) {
        const { value } = results[i] as PromiseFulfilledResult<ListedChange[]>;
        expect(value.map((c) => sameChange(c.ref, change))).toEqual([true]);
      }
    },
  },
  {
    name: "changesClosingEach: no tickets",
    async run(world) {
      expect(await given(world.host.changesClosingEach([]))).toEqual([]);
    },
  },
];

/** What the host's answer or error holds, and Klyro's error must not. */
const HOST_TEXT = "text-of-the-host";

type Download = (limits: { maxBytes: number; signal?: AbortSignal }) => Promise<readonly Uint8Array[]>;

/** The methods that download something. */
export const DOWNLOADS = ["downloadCiArtifact", "ciJobLog"] as const;

const JOB = {
  id: 70,
  name: "test",
  status: "completed",
  conclusion: "failure",
  headSha: H,
  steps: [
    { number: 1, name: "Set up job", conclusion: "success", startedAt: "2026-12-10T12:00:00Z", completedAt: "2026-12-10T12:00:02Z" },
    { number: 2, name: "Run tests", conclusion: "failure", startedAt: "2026-12-10T12:00:02Z", completedAt: "2026-12-10T12:01:00Z" },
    { number: 3, name: "Clean up", conclusion: null, startedAt: null, completedAt: null },
  ],
};

/** Seeds what `method` downloads, and gives its source and the call. */
function seedDownload(world: CodeHostWorld, method: (typeof DOWNLOADS)[number], seed: SeedDownload): { source: ArtifactSource; download: Download } {
  const t100 = world.seedTicket("Zed/App#100");
  const c110 = world.seedChange("Zed/App#110", { closes: [t100] });
  const none = new AbortController().signal;
  if (method === "ciJobLog") {
    needs(world, method, ["seedJob"]);
    const source = world.seedJob?.(c110, { ...JOB, ...seed }) as ArtifactSource;
    return { source, download: async ({ maxBytes, signal = none }) => (await world.host.ciJobLog?.(c110, JOB.id, { maxBytes, signal })) ?? [] };
  }
  needs(world, method, ["seedCiRun", "seedArtifact"]);
  world.seedCiRun?.(c110, { id: 7, headSha: H, status: "completed", attempt: 1, jobs: [] });
  const source = world.seedArtifact?.(t100, 7, { id: 70, name: "report", ...seed }) as ArtifactSource;
  return { source, download: async ({ maxBytes, signal = none }) => (await world.host.downloadCiArtifact?.(t100, 70, { maxBytes, signal })) ?? [] };
}

/** A case, for each method that downloads, of the download of 3 pieces, 6 bytes in all, unless `seed` says otherwise. */
function downloadCase(name: string, seed: Partial<SeedDownload>, run: (world: CodeHostWorld, download: Download, source: ArtifactSource) => Promise<void>): CodeHostCase[] {
  return DOWNLOADS.map((method) => ({
    name: `${method}: ${name}`,
    async run(world) {
      if (world.host[method] === undefined) return;
      const { source, download } = seedDownload(world, method, { pieces: [Uint8Array.of(1, 2, 3), Uint8Array.of(4), Uint8Array.of(5, 6)], ...seed });
      await run(world, download, source);
    },
  }));
}

function failedDownload(name: string, how: DownloadFailure): CodeHostCase[] {
  return downloadCase(name, { fails: { how, text: HOST_TEXT } }, async (world, download) => {
    const error = await failureOf(world, () => download({ maxBytes: 100 }));
    expect(error).toBeInstanceOf(ArtifactDownloadError);
    expect((error as ArtifactDownloadError).gone).toBe(how === "gone" ? true : undefined);
    // Its message, its stack, its cause and every other field.
    expect(inspect(error, { depth: null, showHidden: true })).not.toContain(HOST_TEXT);
  });
}

const CI_CASES: readonly CodeHostCase[] = [
  {
    name: "defaultBranchCi",
    async run(world) {
      const host = world.host;
      if (host.defaultBranchCi === undefined) return;
      needs(world, "defaultBranchCi", ["seedCiRun"]);
      const t100 = world.seedTicket("Zed/App#100");
      world.setDefaultBranch(t100, "trunk");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100], baseRef: "trunk", defaultBranch: "trunk" });
      expect(await host.defaultBranchCi(t100)).toBeUndefined();
      const push = { headSha: H, status: "completed", conclusion: "failure", attempt: 1, event: "push", branch: "trunk", jobs: [] };
      const job = { name: "test", status: "completed", conclusion: "failure", runnerName: "ubuntu-24", steps: 3 };
      world.seedCiRun?.(c110, { ...push, id: 7 });
      world.seedCiRun?.(c110, { ...push, id: 9, headSha: B, attempt: 2, jobs: [job] });
      world.seedCiRun?.(c110, { ...push, id: 11, event: "pull_request", branch: "klyro/110" });
      world.seedCiRun?.(c110, { ...push, id: 12, event: "pull_request", fork: true });
      world.seedCiRun?.(c110, { ...push, id: 13, branch: "main" });
      world.seedCiRun?.(c110, { ...push, id: 14, workflow: { id: 2, name: "Docs" } });
      const run = await host.defaultBranchCi(t100);
      expect(run).toMatchObject({ id: 9, branch: "trunk", headSha: B, status: "completed", attempt: 2 });
      expect(run?.jobs.map(({ url: _url, ...rest }) => rest)).toEqual([job]);
      expect(changeRunUrl(c110, run?.url ?? "")).toBe(run?.url);
    },
  },
  {
    name: "pushRuns",
    async run(world) {
      const host = world.host;
      if (host.pushRuns === undefined) return;
      needs(world, "pushRuns", ["seedCiRun"]);
      const { signal } = new AbortController();
      const c110 = world.seedChange("Zed/App#110", { closes: [world.seedTicket("Zed/App#100")] });
      const other = world.seedChange("Zed/Other#110", { closes: [world.seedTicket("Zed/Other#100")] });
      const green = { name: "test", status: "completed", conclusion: "success", runnerName: "ubuntu-24", steps: 3 };
      const push = { headSha: H, status: "completed", conclusion: "success", attempt: 1, event: "push", branch: "trunk", jobs: [green] };
      expect(await host.pushRuns("Zed/App", "trunk", signal)).toEqual([]);
      world.seedCiRun?.(c110, { ...push, id: 9, headSha: B, status: "in_progress", conclusion: undefined });
      world.seedCiRun?.(c110, { ...push, id: 7 });
      world.seedCiRun?.(c110, { ...push, id: 10, conclusion: "failure" });
      world.seedCiRun?.(c110, { ...push, id: 11, event: "pull_request" });
      world.seedCiRun?.(c110, { ...push, id: 12, event: "schedule" });
      world.seedCiRun?.(c110, { ...push, id: 13, branch: "main" });
      world.seedCiRun?.(c110, { ...push, id: 14, workflow: { id: 2, name: "Docs" } });
      world.seedCiRun?.(other, { ...push, id: 15, workflow: { id: 2, name: "Docs" } });
      const runs = await host.pushRuns("Zed/App", "trunk", signal);
      expect(runs.map(({ runNumber: _runNumber, ...run }) => run)).toEqual([
        { id: 10, headSha: H, status: "completed", conclusion: "failure" },
        { id: 9, headSha: B, status: "in_progress", conclusion: null },
        { id: 7, headSha: H, status: "completed", conclusion: "success" },
      ]);
      const [first, second, third] = runs.map((run) => run.runNumber);
      expect([Number(first) > Number(second), Number(second) > Number(third)]).toEqual([true, true]);
      expect(await host.pushRuns("Zed/Other", "trunk", signal)).toEqual([]);
      await expect(host.pushRuns("Zed/App", "trunk", AbortSignal.abort())).rejects.toThrow();
    },
  },
  {
    name: "pushRuns: more than it gives",
    async run(world) {
      const host = world.host;
      if (host.pushRuns === undefined) return;
      needs(world, "pushRuns", ["seedCiRun"]);
      const c110 = world.seedChange("Zed/App#110", { closes: [world.seedTicket("Zed/App#100")] });
      const ids = Array.from({ length: PUSH_RUNS + 1 }, (_, i) => i + 1);
      for (const id of ids) world.seedCiRun?.(c110, { id, headSha: H, status: "completed", attempt: 1, event: "push", branch: "main", jobs: [] });
      const runs = await host.pushRuns("Zed/App", "main", new AbortController().signal);
      expect(runs.map((run) => run.id)).toEqual(ids.slice(1).reverse());
    },
  },
  {
    name: "runJobs",
    async run(world) {
      const host = world.host;
      if (host.runJobs === undefined) return;
      needs(world, "runJobs", ["seedCiRun"]);
      const { signal } = new AbortController();
      const c110 = world.seedChange("Zed/App#110", { closes: [world.seedTicket("Zed/App#100")] });
      const lint = { name: "lint", status: "completed", conclusion: "success", runnerName: "ubuntu-24", steps: 2 };
      const failed = { name: "test", status: "completed", conclusion: "failure", runnerName: "ubuntu-24", steps: 3 };
      const run = { headSha: H, status: "in_progress", event: "push", branch: "main" };
      const again = { ...failed, status: "in_progress", conclusion: null };
      world.seedCiRun?.(c110, { ...run, id: 7, attempt: 1, jobs: [failed] });
      world.seedCiRun?.(c110, { ...run, id: 8, attempt: 2, earlierJobs: [lint, failed], jobs: [lint, again] });
      expect((await host.runJobs("Zed/App", 8, signal)).map(({ url: _url, ...job }) => job)).toEqual([lint, again]);
      await expect(host.runJobs("Zed/App", 9, signal)).rejects.toThrow();
      await expect(host.runJobs("Zed/App", 8, AbortSignal.abort())).rejects.toThrow();
    },
  },
  {
    name: "ciRunSource",
    async run(world) {
      const host = world.host;
      if (host.ciRunSource === undefined) return;
      needs(world, "ciRunSource", ["seedCiRun"]);
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100] });
      const run = { headSha: H, status: "completed", attempt: 1, branch: "klyro/110", jobs: [] };
      world.seedCiRun?.(c110, { ...run, id: 7 });
      world.seedCiRun?.(c110, { ...run, id: 8, headSha: B, status: "in_progress", branch: "main", fork: true });
      world.seedCiRun?.(c110, { ...run, id: 9, headRepoGone: true });
      expect(await host.ciRunSource(t100, 7)).toEqual({ status: "completed", fromOwnRepo: true, headBranch: "klyro/110", headSha: H });
      expect(await host.ciRunSource(t100, 8)).toEqual({ status: "in_progress", fromOwnRepo: false, headBranch: "main", headSha: B });
      expect(await host.ciRunSource(t100, 9)).toEqual({ status: "completed", fromOwnRepo: false, headBranch: "klyro/110", headSha: H });
      expect(await host.ciRunSource(t100, 10)).toBeUndefined();
    },
  },
  {
    name: "ciArtifacts",
    async run(world) {
      const host = world.host;
      if (host.ciArtifacts === undefined) return;
      needs(world, "ciArtifacts", ["seedCiRun", "seedArtifact"]);
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100] });
      for (const id of [7, 8]) world.seedCiRun?.(c110, { id, headSha: H, status: "completed", attempt: 1, jobs: [] });
      const put = (runId: number, id: number, name: string, expired: boolean) => world.seedArtifact?.(t100, runId, { id, name, expired, pieces: [new Uint8Array(id), new Uint8Array(1)] });
      put(7, 70, "report", false);
      put(7, 71, "Report", false);
      put(7, 72, "report", true);
      put(7, 73, "report-2", false);
      put(8, 74, "report", false);
      const artifacts = await host.ciArtifacts(t100, 7, "report");
      expect([...artifacts].sort((a, b) => a.id - b.id)).toEqual([
        { id: 70, name: "report", bytes: 71, expired: false },
        { id: 72, name: "report", bytes: 73, expired: true },
      ]);
      expect(await host.ciArtifacts(t100, 7, "gone")).toEqual([]);
    },
  },
  {
    name: "ciArtifacts: 101 of one name",
    async run(world) {
      const host = world.host;
      if (host.ciArtifacts === undefined) return;
      needs(world, "ciArtifacts", ["seedCiRun", "seedArtifact"]);
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100] });
      world.seedCiRun?.(c110, { id: 7, headSha: H, status: "completed", attempt: 1, jobs: [] });
      const ids = Array.from({ length: 101 }, (_, i) => 200 + i);
      for (const id of ids) world.seedArtifact?.(t100, 7, { id, name: "report", pieces: [Uint8Array.of(1)] });
      expect((await host.ciArtifacts(t100, 7, "report")).map((a) => a.id).sort((a, b) => a - b)).toEqual(ids);
    },
  },
  ...downloadCase("the bytes", {}, async (_world, download) => {
    for (const maxBytes of [100, 6]) {
      const pieces = await given(download({ maxBytes }));
      expect(pieces.flatMap((p) => [...p]), `at most ${maxBytes} bytes`).toEqual([1, 2, 3, 4, 5, 6]);
    }
  }),
  ...downloadCase("one byte too many", {}, async (world, download) => {
    expect(await failureOf(world, () => download({ maxBytes: 5 }))).toBeInstanceOf(ArtifactDownloadError);
  }),
  ...downloadCase("stops reading once over the limit", { pieces: Array.from({ length: 100 }, () => new Uint8Array(8)) }, async (world, download, source) => {
    expect(await failureOf(world, () => download({ maxBytes: 8 }))).toBeInstanceOf(ArtifactDownloadError);
    expect(source.taken()).toBeLessThan(10);
  }),
  ...downloadCase("aborted before the call", {}, async (world, download) => {
    expect(await failureOf(world, () => download({ maxBytes: 100, signal: AbortSignal.abort() }))).toBeInstanceOf(ArtifactDownloadError);
  }),
  ...downloadCase("aborted after the first piece", { holdBack: true }, async (world, download, source) => {
    const abort = new AbortController();
    const error = await failureOf(world, async () => {
      const call = download({ maxBytes: 100, signal: abort.signal });
      // A call that fails before it takes a piece must not leave the case waiting.
      await Promise.race([source.firstTaken, call.catch(() => undefined)]);
      abort.abort();
      source.release();
      return call;
    });
    expect(error).toBeInstanceOf(ArtifactDownloadError);
    expect(source.taken()).toBeGreaterThan(0);
  }),
  ...failedDownload("refused", "refused"),
  ...failedDownload("gone", "gone"),
  ...failedDownload("fails before the first byte", "not-started"),
  ...failedDownload("breaks off midway", "broken-off"),
  {
    name: "ciJob",
    async run(world) {
      const { host } = world;
      if (host.ciJob === undefined) return;
      needs(world, "ciJob", ["seedJob"]);
      const c110 = world.seedChange("Zed/App#110", { closes: [world.seedTicket("Zed/App#100")] });
      const other = world.seedChange("Zed/Other#110", { closes: [world.seedTicket("Zed/Other#100")] });
      const running = { ...JOB, id: 71, name: "lint", status: "in_progress", conclusion: null, headSha: B, steps: [] };
      for (const job of [JOB, running]) world.seedJob?.(c110, { ...job, pieces: [] });
      for (const job of [JOB, running]) {
        const read = await host.ciJob(c110, job.id);
        expect(read).toEqual({ ...job, url: read?.url });
        expect(read?.url).toMatch(/^https:/);
      }
      expect(await host.ciJob(c110, 72)).toBeUndefined();
      expect(await host.ciJob(other, JOB.id), "a job of another repo").toBeUndefined();
    },
  },
  {
    name: "ciJobLog: a job of another repo",
    async run(world) {
      const { host } = world;
      if (host.ciJobLog === undefined) return;
      needs(world, "ciJobLog", ["seedJob"]);
      const c110 = world.seedChange("Zed/App#110", { closes: [world.seedTicket("Zed/App#100")] });
      const other = world.seedChange("Zed/Other#110", { closes: [world.seedTicket("Zed/Other#100")] });
      world.seedJob?.(c110, { ...JOB, pieces: [Uint8Array.of(1)] });
      const error = await failureOf(world, async () => host.ciJobLog?.(other, JOB.id, { maxBytes: 100, signal: new AbortController().signal }));
      expect(error).toBeInstanceOf(ArtifactDownloadError);
      expect((error as ArtifactDownloadError).gone).toBe(true);
    },
  },
];

const VERDICT_CASES: readonly CodeHostCase[] = [
  {
    name: "changeVerdicts: state, head and decision",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const seeds: ReadonlyArray<{ state: LinkedPull["state"]; headSha: string; decision?: ReviewDecision }> = [
        { state: "open", headSha: H, decision: "approved" },
        { state: "closed", headSha: B, decision: "changes_requested" },
        { state: "merged", headSha: H, decision: "review_required" },
        { state: "open", headSha: B },
      ];
      for (const [i, seed] of seeds.entries()) {
        const change = world.seedChange(`Zed/App#${110 + i}`, { closes: [t100], ...seed });
        expect(await world.host.changeVerdicts(change)).toEqual({ decision: "none", ...seed, approved: false, truncated: false, reviews: [] });
      }
    },
  },
  {
    name: "changeVerdicts: reviewers and their standing",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", {
        closes: [t100],
        author: "mallory",
        reviews: [
          { by: "nora", writer: false, state: "APPROVED", commit: H },
          { by: null, writer: false, state: "APPROVED", commit: H },
          { by: "Mallory", state: "APPROVED", commit: H },
          { by: "review-bee", bot: true, state: "APPROVED", commit: H },
          { by: "rita", state: "CHANGES_REQUESTED", commit: B },
        ],
      });
      const { reviews, truncated } = await world.host.changeVerdicts(c110);
      expect(truncated).toBe(false);
      const sorted = (list: readonly ReviewerVerdict[]) => [...list].sort((a, b) => a.author.localeCompare(b.author));
      const writers: ReviewerVerdict[] = [
        { author: "Mallory", bot: false, verdict: "approved", commit: H, standing: "change-author" },
        { author: "review-bee", bot: true, verdict: "approved", commit: H, standing: "counts" },
        { author: "rita", bot: false, verdict: "changes_requested", commit: B, standing: "counts" },
      ];
      const others: ReviewerVerdict[] = [
        { author: "", bot: false, verdict: "approved", commit: H, standing: "deleted-account" },
        { author: "nora", bot: false, verdict: "approved", commit: H, standing: "no-write-access" },
      ];
      expect(sorted(reviews)).toEqual(sorted([...writers, ...others]));
      expect(sorted(reviews.slice(0, 3)), "those with write access come first").toEqual(sorted(writers));
    },
  },
  {
    name: "changeVerdicts: approved",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const approval: SeedReview = { by: "rita", state: "APPROVED", commit: H };
      const seeds: ReadonlyArray<{ why: string; reviews: SeedReview[]; decision?: ReviewDecision; approved: boolean }> = [
        { why: "a writer approved the head", reviews: [approval], decision: "approved", approved: true },
        { why: "a writer approved the head, and the host decides nothing", reviews: [approval], approved: true },
        { why: "the approval is on another commit", reviews: [{ ...approval, commit: B }], approved: false },
        { why: "the reviewer has no write access", reviews: [{ ...approval, writer: false }], approved: false },
        { why: "a writer asks for changes on an older commit", reviews: [approval, { by: "sam", state: "CHANGES_REQUESTED", commit: B }], approved: false },
        { why: "the host still wants a review", reviews: [approval], decision: "review_required", approved: false },
      ];
      for (const [i, { why, approved, ...seed }] of seeds.entries()) {
        const change = world.seedChange(`Zed/App#${110 + i}`, { closes: [t100], ...seed });
        expect((await world.host.changeVerdicts(change)).approved, why).toBe(approved);
      }
    },
  },
  {
    name: "changeVerdicts: more reviewers with write access than one read takes",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", {
        closes: [t100],
        moreReviewers: "with-write-access",
        reviews: [
          { by: "rita", state: "APPROVED", commit: H },
          { by: "nora", writer: false, state: "APPROVED", commit: H },
        ],
      });
      const read = await world.host.changeVerdicts(c110);
      expect(read.truncated).toBe(true);
      expect(read.approved).toBeUndefined();
      expect(read.reviews.map((r) => [r.author, r.standing])).toEqual([["rita", "counts"], ["nora", "access-not-known"]]);
    },
  },
  {
    name: "changeVerdicts: more reviewers in all than one read takes",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const seed: SeedChange = {
        closes: [t100],
        reviews: [
          { by: "rita", state: "APPROVED", commit: H },
          { by: "nora", writer: false, state: "APPROVED", commit: H },
        ],
      };
      const all = await world.host.changeVerdicts(world.seedChange("Zed/App#110", seed));
      const cut = await world.host.changeVerdicts(world.seedChange("Zed/App#111", { ...seed, moreReviewers: "in-all" }));
      expect(all).toMatchObject({ truncated: false, approved: true });
      expect(cut).toEqual({ ...all, truncated: true });
    },
  },
];

export const CODEHOST_CASES: readonly CodeHostCase[] = [
  {
    name: "owner",
    async run(world) {
      expect(await world.host.owner()).toBe(world.owner);
    },
  },
  {
    name: "no closing changes",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const t101 = world.seedTicket("Zed/App#101");
      world.seedChange("Zed/App#110", { closes: [t101] });
      expect(await world.host.changesClosing(t100)).toEqual([]);
    },
  },
  {
    name: "open first",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const t101 = world.seedTicket("Zed/App#101");
      world.seedChange("Zed/App#110", { closes: [t100], state: "closed" });
      world.seedChange("Zed/App#111", { closes: [t100], state: "merged" });
      const c112 = world.seedChange("Zed/App#112", { closes: [t100] });
      const c113 = world.seedChange("Zed/App#113", { closes: [t100] });
      const c114 = world.seedChange("Zed/App#114", { closes: [t101] });
      const pulls = await world.host.changesClosing(t100);
      expect(pulls).toHaveLength(4);
      const [first, second, third, fourth] = pulls as [LinkedPull, LinkedPull, LinkedPull, LinkedPull];
      const firstTwo = [first, second];
      expect(firstTwo.some((p) => sameChange(p.ref, c112))).toBe(true);
      expect(firstTwo.some((p) => sameChange(p.ref, c113))).toBe(true);
      expect(firstTwo.map((p) => p.state)).toEqual(["open", "open"]);
      expect([third.state, fourth.state].sort()).toEqual(["closed", "merged"]);
      expect(pulls.some((p) => sameChange(p.ref, c114))).toBe(false);
      for (const p of pulls) {
        if (p.state === "merged") expect(typeof p.mergedAt).toBe("string");
        else expect(p.mergedAt).toBeUndefined();
      }
    },
  },
  {
    name: "linked change fields",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100], draft: true, headRef: "klyro/100", checks: "success" });
      const pulls = await world.host.changesClosing(t100);
      expect(pulls).toHaveLength(1);
      const p = entry(pulls, c110);
      expect(p.url).toBe(changeUrl(p.ref));
      expect(p.state).toBe("open");
      expect(p.draft).toBe(true);
      expect(p.headSha).toBe(H);
      expect(p.headRef).toBe("klyro/100");
      expect(p.baseRef).toBe("main");
      expect(p.defaultBranch).toBe("main");
      expect(p.checks).toBe("success");
      expect(p.author).toBe(world.owner);
      expect(p.closesCount).toBe(1);
      expect(p.statuses).toEqual([]);
      expect(p.checkRuns).toEqual([]);
      expect(p.checkRunsTruncated).toBe(false);
    },
  },
  {
    name: "change author",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100], author: "mallory" });
      const c111 = world.seedChange("Zed/App#111", { closes: [t100] });
      const pulls = await world.host.changesClosing(t100);
      expect(entry(pulls, c110).author).toBe("mallory");
      expect(entry(pulls, c111).author).toBe(world.owner);
    },
  },
  {
    name: "approval at head",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100], reviews: [{ state: "APPROVED", commit: H, by: "rita" }] });
      const c111 = world.seedChange("Zed/App#111", { closes: [t100], reviews: [{ state: "APPROVED", commit: B, by: "rita" }] });
      const c112 = world.seedChange("Zed/App#112", {
        closes: [t100],
        reviews: [
          { state: "APPROVED", commit: H, by: "rita" },
          { state: "CHANGES_REQUESTED", commit: H, by: "sam" },
        ],
      });
      const c113 = world.seedChange("Zed/App#113", {
        closes: [t100],
        author: "mallory",
        reviews: [{ state: "APPROVED", commit: H, by: "mallory" }],
      });
      const c114 = world.seedChange("Zed/App#114", {
        closes: [t100],
        reviews: [{ state: "APPROVED", commit: H, by: "nora", writer: false }],
      });
      const pulls = await world.host.changesClosing(t100);
      expect(entry(pulls, c110).approvedAtHead, "a writer approved the head").toBe(true);
      expect(entry(pulls, c111).approvedAtHead, "the approval is on another commit").toBe(false);
      expect(entry(pulls, c112).approvedAtHead, "a writer asks for changes").toBe(false);
      expect(entry(pulls, c113).approvedAtHead, "the author approved their own change").toBe(false);
      expect(entry(pulls, c114).approvedAtHead, "the reviewer has no write access").toBe(false);
    },
  },
  {
    name: "stale head",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100], checks: "success", lastCommitSha: B });
      world.setStatusAs(c110, H, world.owner, { context: "klyro/review", state: "success", description: "ok" });
      const p = entry(await world.host.changesClosing(t100), c110);
      expect(p.checks).toBe("pending");
      expect(p.statuses).toEqual([]);
      expect(p.checkRuns).toEqual([]);
      expect(p.checkRunsTruncated).toBe(false);
    },
  },
  {
    name: "status creator",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100] });
      world.setStatusAs(c110, H, world.owner, { context: "klyro/proof", state: "success", description: "ok" });
      world.setStatusAs(c110, H, "mallory", { context: "klyro/review", state: "success", description: "forged" });
      world.setStatusAs(c110, H, world.owner, { context: "klyro/security", state: "pending", description: "running" });
      world.setStatusAs(c110, H, world.owner, { context: "klyro/security", state: "failure", description: "found 1" });
      world.setStatusAs(c110, "c".repeat(40), world.owner, { context: "klyro/other", state: "success", description: "x" });
      const p = entry(await world.host.changesClosing(t100), c110);
      const statuses = [...p.statuses].sort((a, b) => a.context.localeCompare(b.context));
      expect(statuses).toEqual([
        { context: "klyro/proof", state: "success", creator: world.owner, description: "ok" },
        { context: "klyro/review", state: "success", creator: "mallory", description: "forged" },
        { context: "klyro/security", state: "failure", creator: world.owner, description: "found 1" },
      ]);
    },
  },
  {
    name: "read change",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100], body: "Closes Zed/App#100" });
      const c111 = world.seedChange("Zed/App#111", { closes: [t100], state: "merged" });
      const c112 = world.seedChange("Zed/App#112", { closes: [t100], state: "closed", headSha: "d".repeat(40), baseRef: "dev" });
      expect(await world.host.readChange(c110)).toEqual({ body: "Closes Zed/App#100", headSha: H, baseRef: "main", state: "open" });
      expect((await world.host.readChange(c111)).state).toBe("merged");
      expect(await world.host.readChange(c112)).toEqual({ body: "", headSha: "d".repeat(40), baseRef: "dev", state: "closed" });
    },
  },
  {
    name: "change files",
    async run(world) {
      const t100 = world.seedTicket("Zed/App#100");
      const files: PullFile[] = [
        { filename: "src/a.ts", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" },
        { filename: "src/new.ts", status: "renamed", previousFilename: "src/old.ts" },
        { filename: "logo.png", status: "added" },
      ];
      const c110 = world.seedChange("Zed/App#110", { closes: [t100], files });
      const c111 = world.seedChange("Zed/App#111", { closes: [t100] });
      expect(await world.host.changeFiles(c110)).toEqual(files);
      expect(await world.host.changeFiles(c111)).toEqual([]);
    },
  },
  {
    name: "ci run",
    async run(world) {
      const host = world.host;
      if (host.ciJobs === undefined) return;
      expect(world.seedCiRun, "a host with ciJobs needs a world with seedCiRun").toBeDefined();
      const seedCiRun = world.seedCiRun?.bind(world) as NonNullable<CodeHostWorld["seedCiRun"]>;
      const t100 = world.seedTicket("Zed/App#100");
      const c110 = world.seedChange("Zed/App#110", { closes: [t100] });
      expect(await host.ciJobs(c110, H)).toBeUndefined();
      seedCiRun(c110, {
        id: 7,
        headSha: H,
        status: "completed",
        attempt: 1,
        jobs: [{ name: "test", status: "completed", conclusion: "failure", runnerName: "ubuntu-24", steps: 3 }],
      });
      seedCiRun(c110, {
        id: 9,
        headSha: H,
        status: "in_progress",
        attempt: 2,
        jobs: [{ name: "test", status: "in_progress", conclusion: null, runnerName: null, steps: 0 }],
      });
      seedCiRun(c110, { id: 11, headSha: B, status: "completed", attempt: 1, jobs: [] });
      const run = await host.ciJobs(c110, H);
      expect(run).toBeDefined();
      if (run === undefined) return;
      expect(run.id).toBe(9);
      expect(run.status).toBe("in_progress");
      expect(run.attempt).toBe(2);
      expect(run.jobs.map(({ url: _url, ...job }) => job)).toEqual([
        { name: "test", status: "in_progress", conclusion: null, runnerName: null, steps: 0 },
      ]);
      for (const job of run.jobs) expect(typeof job.url).toBe("string");
      expect(changeRunUrl(c110, run.url)).toBe(run.url);
    },
  },
  ...WRITE_CASES,
  ...READ_CASES,
  ...REVIEW_CASES,
  ...PROTECTION_CASES,
  ...CLOSING_EACH_CASES,
  ...CI_CASES,
  ...VERDICT_CASES,
];

/** Runs every case of the contract against the code host `make` builds, each on a fresh world. */
export function codeHostContract(label: string, make: () => CodeHostWorld | Promise<CodeHostWorld>): void {
  describe(label, () => {
    for (const c of CODEHOST_CASES) {
      it(c.name, async () => {
        await c.run(await make());
      });
    }
  });
}
