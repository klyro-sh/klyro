/**
 * The code host contract: what every `CodeHost` (src/codehost/codehost.ts)
 * must answer, written only against that interface. A new code host implements
 * `CodeHost` and passes `codeHostContract`, run from its own test file with a
 * world that seeds tickets and changes and acts as other accounts would.
 * test/codehost-contract.test.ts is the GitHub run.
 *
 * The suite covers every write of the interface and the reads that belong to
 * them: the owner, the changes that close a ticket or come from a branch, one
 * change read fresh, its files, checks, review threads and CI runs. It does not
 * cover `readReview`, `changeVerdicts`, `findingThreads`, `branchProtection`,
 * `changesClosingEach`, `defaultBranchCi`, `ciRunSource`, `ciArtifacts` and
 * `downloadCiArtifact` yet.
 *
 * The contract itself sets two rules that the interface's comments do not say:
 * - the error of a write the host refused holds the reason the host gave;
 * - a status description that is too long is cut to a beginning that ends with
 *   `…`, not refused.
 *
 * A write that is sent once stands exactly once after its answer was lost, and
 * fails with a `ChangeWriteUnconfirmedError`. A world loses one answer only, so
 * a host that tries again succeeds, and fails the case. The writes a host may
 * repeat are not judged after a lost answer.
 *
 * Every case runs on a fresh world, on repo Zed/App. Tickets are #100 and up,
 * changes #110 and up.
 */
import { describe, expect, it } from "vitest";
import {
  BranchNotFoundError,
  type ChangeCheck,
  type ChangeEdit,
  type ChangeThread,
  ChangeWriteUnconfirmedError,
  type ChecksState,
  type CodeHost,
  type LinkedPull,
} from "../src/codehost/codehost.js";
import type { PullFile } from "../src/pipeline/dependencies.js";
import { changeRunUrl, changeUrl, sameChange, type ChangeRef, type TicketRef } from "../src/refs.js";

/** A review a world puts on a change, as its reviewer would. */
export interface SeedReview {
  state: "APPROVED" | "CHANGES_REQUESTED";
  /** The commit the review was given on. */
  commit: string;
  /** The reviewer's login. */
  by: string;
  /** The reviewer has write access; true by default. */
  writer?: boolean | undefined;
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
  /** None by default. */
  reviews?: readonly SeedReview[] | undefined;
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
  workflow?: { id: number; name: string } | undefined;
  /** What started it, such as `push`. */
  event?: string | undefined;
  /** None by default. */
  conclusion?: string | undefined;
  /** The branch it ran on. */
  branch?: string | undefined;
  /** Its head is in a fork; false by default. */
  fork?: boolean | undefined;
}

/** The checks on a change's head, in the order the host holds them. */
export interface SeedChecks {
  checks: readonly ChangeCheck[];
  /** The host holds more checks than it gives; false by default. */
  more?: boolean | undefined;
}

/** A review thread with its first comment. */
export interface SeedThread {
  text: string;
  /** The login of the comment's author. */
  by: string;
  resolved: boolean;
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
  /** The host's next write takes effect, but its answer never arrives. Later calls are normal. */
  loseNextAnswer(): void;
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
function needs(world: CodeHostWorld, method: keyof CodeHost, hooks: ReadonlyArray<"seedCiRun" | "reruns">): void {
  for (const hook of hooks) expect(world[hook], `a host with ${method} needs a world with ${hook}`).toBeDefined();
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

const WRITE_CASES: readonly CodeHostCase[] = [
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
