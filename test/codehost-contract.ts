/**
 * The code host contract: what every `CodeHost` (src/codehost/codehost.ts)
 * must answer, written only against that interface. A new code host implements
 * `CodeHost` and passes `codeHostContract`, run from its own test file with a
 * world that seeds tickets and changes and acts as other accounts would.
 * test/codehost-contract.test.ts is the GitHub run.
 *
 * The suite covers reads only: the owner, the changes that close a ticket, one
 * change read fresh, its files and its CI run. The writes, the review reads,
 * branch protection and a fake code host come in later parts of #162.
 *
 * Every case runs on a fresh world, on repo Zed/App. Tickets are #100 and up,
 * changes #110 and up.
 */
import { describe, expect, it } from "vitest";
import type { ChecksState, CodeHost, LinkedPull } from "../src/codehost/codehost.js";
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

/** A run of the repo's CI workflow; a higher `id` is a newer run. */
export interface SeedCiRun {
  id: number;
  headSha: string;
  status: string;
  attempt: number;
  jobs: readonly CiJobSeed[];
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
  /** Required when `host.ciJobs` is defined. */
  seedCiRun?(change: ChangeRef, run: SeedCiRun): void;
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
