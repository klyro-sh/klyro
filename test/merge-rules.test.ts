import { describe, expect, it, vi } from "vitest";
import type { CheckRunSummary, CommitStatus, LinkedPull } from "../src/codehost/codehost.js";
import type { PullFile } from "../src/pipeline/dependencies.js";
import {
  type FileRules,
  filesHold,
  mergeEvidence,
  type Readiness,
  notReadyTimer,
  pullFacts,
  pullFileChecks,
  qualityGateGaps,
  settleAfresh,
  settled,
  SETTLE_MS,
  type UnmetReason,
} from "../src/pipeline/merge-rules.js";
import { MAX_PULL_FILES } from "../src/pipeline/sensitive-paths.js";
import { emptyState } from "../src/pipeline/state.js";
import { parseChangeRef } from "../src/refs.js";
import { packageJsonPatch } from "./dependency-fixtures.js";

const HEAD = "a".repeat(40);
const OTHER_HEAD = "b".repeat(40);
const NOW = 1_800_000_000_000;
/** The state's key of the PR below: its ref, lowercased. */
const KEY = "o/r#10";
const MARK = `settle-afresh:${KEY}`;

/** A PR that is ready to merge and that no ticket is linked to. */
function pullOf(over: Partial<LinkedPull> = {}): LinkedPull {
  return {
    ref: parseChangeRef("O/r#10"),
    url: "https://github.com/O/r/pull/10",
    state: "open",
    draft: false,
    headSha: HEAD,
    headRef: "triage/fix",
    checks: "success",
    mergeState: "clean",
    reviewDecision: "approved",
    approvedAtHead: true,
    closesCount: 0,
    author: "owner",
    baseRef: "main",
    defaultBranch: "main",
    conflicting: false,
    statuses: [],
    checkRuns: [],
    checkRunsTruncated: false,
    ...over,
  };
}

const FIRST = { settled: false, note: "O/r#10: ready; merges after it settles for 120s" };
const SETTLING = { settled: false, note: "O/r#10: ready; settling" };
const SETTLED = { settled: true };

describe("settled", () => {
  it("counts from the first run that sees a head with no changedAt, to the millisecond", () => {
    const state = emptyState();
    expect(settled(state, pullOf(), NOW)).toEqual(FIRST);
    expect(state.readySince).toEqual({ [KEY]: { head: HEAD, since: NOW } });
    expect(settled(state, pullOf(), NOW + 119_999)).toEqual(SETTLING);
    expect(settled(state, pullOf(), NOW + 120_000)).toEqual(SETTLED);
    expect(state.readySince).toEqual({ [KEY]: { head: HEAD, since: NOW } });
    expect(state.sent).toEqual({});
  });

  it("settles in the first run when GitHub's time is two minutes old and there is no mark", () => {
    expect(settled(emptyState(), pullOf({ changedAt: NOW - SETTLE_MS }), NOW)).toEqual(SETTLED);
    expect(settled(emptyState(), pullOf({ changedAt: NOW - SETTLE_MS + 1 }), NOW)).toEqual(FIRST);
  });

  it("ignores a changedAt ahead of the clock and counts from readySince", () => {
    const state = emptyState();
    const pull = pullOf({ changedAt: NOW + 10 * SETTLE_MS });
    expect(settled(state, pull, NOW)).toEqual(FIRST);
    expect(settled(state, pull, NOW + SETTLE_MS - 1)).toEqual(SETTLING);
    expect(settled(state, pull, NOW + SETTLE_MS)).toEqual(SETTLED);
  });

  it.each([undefined, NOW - SETTLE_MS])("starts over with the mark set when readySince is of another head (changedAt %s)", (changedAt) => {
    const state = emptyState();
    state.readySince[KEY] = { head: OTHER_HEAD, since: NOW - 10 * SETTLE_MS };
    expect(settled(state, pullOf(changedAt === undefined ? {} : { changedAt }), NOW)).toEqual(FIRST);
    expect(state.readySince[KEY]).toEqual({ head: HEAD, since: NOW });
    expect(state.sent).toEqual({ [MARK]: NOW });
  });

  it("with the mark set, counts from readySince when it is later than changedAt, and clears the mark once settled", () => {
    const state = emptyState();
    const pull = pullOf({ changedAt: NOW - SETTLE_MS });
    settleAfresh(state, pull.ref, NOW - 1);
    expect(settled(state, pull, NOW)).toEqual(FIRST);
    expect(settled(state, pull, NOW + SETTLE_MS - 1)).toEqual(SETTLING);
    expect(state.sent).toEqual({ [MARK]: NOW - 1 });
    expect(settled(state, pull, NOW + SETTLE_MS)).toEqual(SETTLED);
    expect(state.sent).toEqual({});
  });

  it("with the mark set, counts from changedAt when it is later than readySince", () => {
    const state = emptyState();
    settleAfresh(state, pullOf().ref, NOW);
    expect(settled(state, pullOf(), NOW)).toEqual(FIRST);
    const pull = pullOf({ changedAt: NOW + 1000 });
    expect(settled(state, pull, NOW + SETTLE_MS)).toEqual(SETTLING);
    expect(state.sent).toEqual({ [MARK]: NOW });
    expect(settled(state, pull, NOW + SETTLE_MS + 1000)).toEqual(SETTLED);
    expect(state.sent).toEqual({});
  });
});

describe("notReadyTimer", () => {
  const since = NOW - 60_000;
  const seen = (head: string) => {
    const state = emptyState();
    state.readySince[KEY] = { head, since };
    return state;
  };
  const NOT_APPROVED: UnmetReason = { why: "not approved", timed: true };
  const PENDING: UnmetReason = { why: "checks pending", timed: true };
  const GATE: UnmetReason = { why: "quality gate not passed", timed: true };
  /** What the caller found: approved, green and mergeable, but for what a test sets. */
  const found = (over: Partial<Readiness>): Readiness => ({ approved: true, green: true, mergeable: true, unmet: [], ...over });
  const UNKNOWN = found({ mergeable: false });

  it("keeps this head's time while only GitHub's merge state is unknown", () => {
    const state = seen(HEAD);
    expect(notReadyTimer(state, pullOf({ mergeState: "unknown" }), UNKNOWN, NOW)).toBe("kept");
    expect(state.readySince).toEqual({ [KEY]: { head: HEAD, since } });
    expect(state.sent).toEqual({});
  });

  it("drops another head's time and sets the mark while the merge state is unknown", () => {
    const state = seen(OTHER_HEAD);
    expect(notReadyTimer(state, pullOf({ mergeState: "unknown" }), UNKNOWN, NOW)).toBe("kept");
    expect(state.readySince).toEqual({});
    expect(state.sent).toEqual({ [MARK]: NOW });
  });

  it("sets nothing for a head never seen ready while the merge state is unknown", () => {
    const state = emptyState();
    expect(notReadyTimer(state, pullOf({ mergeState: "unknown" }), UNKNOWN, NOW)).toBe("kept");
    expect(state).toEqual(emptyState());
  });

  it.each([
    ["an approval, on a blocked PR", "blocked", found({ approved: false, mergeable: false, unmet: [NOT_APPROVED] })],
    ["a check, on a blocked PR", "blocked", found({ green: false, mergeable: false, unmet: [PENDING] })],
    ["the gate alone", "clean", found({ unmet: [GATE] })],
    ["the gate, with the merge state unknown", "unknown", found({ mergeable: false, unmet: [GATE] })],
  ] as const)("drops the time and sets no mark when every reason has a time from GitHub: %s", (_name, mergeState, notReady) => {
    const state = seen(HEAD);
    expect(notReadyTimer(state, pullOf({ mergeState }), notReady, NOW)).toBe("dropped");
    expect(state.readySince).toEqual({});
    expect(state.sent).toEqual({});
  });

  it("sets the mark for a conflict among reasons that have a time", () => {
    const state = seen(HEAD);
    const notReady = found({ approved: false, mergeable: false, unmet: [NOT_APPROVED, { why: "conflicts" }] });
    expect(notReadyTimer(state, pullOf({ mergeState: "dirty" }), notReady, NOW)).toBe("dropped");
    expect(state.readySince).toEqual({});
    expect(state.sent).toEqual({ [MARK]: NOW });
  });

  it.each([[[]], [[GATE]]])("sets the mark when GitHub blocks an approved, green PR (reasons %j)", (unmet) => {
    const state = seen(HEAD);
    expect(notReadyTimer(state, pullOf({ mergeState: "blocked" }), found({ mergeable: false, unmet }), NOW)).toBe("dropped");
    expect(state.readySince).toEqual({});
    expect(state.sent).toEqual({ [MARK]: NOW });
  });
});

describe("pullFileChecks", () => {
  const file = (filename: string, patch?: string): PullFile => ({ filename, status: "modified", ...(patch === undefined ? {} : { patch }) });
  const rules = (over: Partial<FileRules> = {}): FileRules => ({ repos: ["O/r"], holdDependencies: false, sensitivePaths: [], sensitiveExcept: [], ...over });
  const hostOf = (...files: PullFile[]) => ({ files: vi.fn(async () => files) });
  const NOTHING = { dependencies: [], sensitive: [], alwaysAsk: [], reachesOthers: [], excepted: 0, capped: false };

  it("reads the files once per head, and again on a new head", async () => {
    const state = emptyState();
    const host = hostOf(file("src/a.ts"));
    expect(await pullFileChecks(host, state, pullOf(), NOW, rules())).toEqual({ files: NOTHING });
    await pullFileChecks(host, state, pullOf(), NOW + 1, rules());
    expect(host.files).toHaveBeenCalledTimes(1);
    expect(host.files).toHaveBeenCalledWith(pullOf().ref);
    expect(state.pullFiles).toEqual({ [KEY]: { head: HEAD, at: NOW, names: ["src/a.ts"], capped: false } });
    expect(state.dependencies).toEqual({});
    await pullFileChecks(host, state, pullOf({ headSha: OTHER_HEAD }), NOW + 2, rules());
    expect(host.files).toHaveBeenCalledTimes(2);
    expect(state.pullFiles[KEY]).toMatchObject({ head: OTHER_HEAD, at: NOW + 2 });
  });

  it("names a sensitive file, and counts one gates.sensitiveExcept takes off", async () => {
    const host = hostOf(file("src/a.ts"), file("build.ts"));
    expect(await pullFileChecks(host, emptyState(), pullOf(), NOW, rules())).toEqual({ files: { ...NOTHING, sensitive: ["build.ts"] } });
    expect(await pullFileChecks(host, emptyState(), pullOf(), NOW, rules({ sensitiveExcept: ["build.ts"] }))).toEqual({ files: { ...NOTHING, excepted: 1 } });
  });

  it("still counts a file sensitive for one of two repos when only the other excepts it", async () => {
    const repos = ["O/r", "Klyro-sh/klyro"] as const;
    const host = hostOf(file("src/update.ts"), file("build.ts"));
    expect(await pullFileChecks(host, emptyState(), pullOf(), NOW, rules())).toEqual({ files: { ...NOTHING, sensitive: ["build.ts"] } });
    expect(await pullFileChecks(host, emptyState(), pullOf(), NOW, rules({ repos, sensitiveExcept: ["o/r:src/update.ts", "o/r:build.ts"] }))).toEqual({
      files: { ...NOTHING, sensitive: ["src/update.ts", "build.ts"] },
    });
  });

  it("applies a list changed since the read to the same head, with no second read", async () => {
    const state = emptyState();
    const host = hostOf(file("src/a.ts"));
    await pullFileChecks(host, state, pullOf(), NOW, rules());
    expect(await pullFileChecks(host, state, pullOf(), NOW, rules({ sensitivePaths: ["src/**"] }))).toEqual({ files: { ...NOTHING, sensitive: ["src/a.ts"] } });
    expect(host.files).toHaveBeenCalledTimes(1);
  });

  it("reads a head again when dependencies are asked for and were not read", async () => {
    const state = emptyState();
    const host = hostOf(file("package.json", packageJsonPatch(1)));
    const except = { sensitiveExcept: ["package.json"] };
    expect(await pullFileChecks(host, state, pullOf(), NOW, rules(except))).toEqual({ files: { ...NOTHING, excepted: 1 } });
    const held = await pullFileChecks(host, state, pullOf(), NOW + 1, rules({ ...except, holdDependencies: true }));
    expect(host.files).toHaveBeenCalledTimes(2);
    expect(held.files?.dependencies).toHaveLength(1);
    expect(state.dependencies[KEY]).toEqual({ head: HEAD, at: NOW + 1, changes: held.files?.dependencies });
    await pullFileChecks(host, state, pullOf(), NOW + 2, rules({ holdDependencies: true }));
    expect(host.files).toHaveBeenCalledTimes(2);
    // Kept, but not held once the switch is off again.
    expect((await pullFileChecks(host, state, pullOf(), NOW + 3, rules())).files?.dependencies).toEqual([]);
  });

  it("says a list at GitHub's limit may be cut off", async () => {
    const list = (n: number) => hostOf(...Array.from({ length: n }, (_, i) => file(`src/${i}.ts`)));
    expect((await pullFileChecks(list(MAX_PULL_FILES), emptyState(), pullOf(), NOW, rules())).files).toEqual({ ...NOTHING, capped: true });
    expect((await pullFileChecks(list(MAX_PULL_FILES - 1), emptyState(), pullOf(), NOW, rules())).files).toEqual(NOTHING);
  });

  it("gives no answer and a note when the code host cannot read files", async () => {
    const state = emptyState();
    expect(await pullFileChecks({}, state, pullOf(), NOW, rules())).toEqual({
      files: undefined,
      note: "O/r#10: Klyro cannot read its files to check for sensitive paths; not merged this run",
    });
    expect(state).toEqual(emptyState());
  });

  it("gives no answer and a note when the read fails, and stores nothing", async () => {
    const state = emptyState();
    const host = { files: () => Promise.reject(new Error("HTTP 502")) };
    expect(await pullFileChecks(host, state, pullOf(), NOW, rules({ holdDependencies: true }))).toEqual({
      files: undefined,
      note: "O/r#10: could not read its files to check dependencies and sensitive paths (HTTP 502); not merged this run",
    });
    expect(state).toEqual(emptyState());
  });

  it("filesHold holds for a dependency, a sensitive file or a cut list, not for an excepted file", () => {
    expect(filesHold({ ...NOTHING, excepted: 1 })).toBe(false);
    expect(filesHold({ ...NOTHING, dependencies: ["package.json: added a 1.0.0"] })).toBe(true);
    expect(filesHold({ ...NOTHING, sensitive: ["build.ts"] })).toBe(true);
    expect(filesHold({ ...NOTHING, alwaysAsk: ["src/gates.ts"] })).toBe(true);
    expect(filesHold({ ...NOTHING, capped: true })).toBe(true);
  });
});

describe("qualityGateGaps with the contexts asked for", () => {
  const APP = 123;
  const TWO = ["klyro/security", "klyro/review"] as const;
  const status = (context: string, state: CommitStatus["state"] = "success", creator = "owner"): CommitStatus => ({ context, state, creator, description: "" });
  const gate = (statuses: CommitStatus[], checkRuns: CheckRunSummary[] = [], checkRunsTruncated = false) => ({ statuses, checkRuns, checkRunsTruncated });
  const both = TWO.map((c) => status(c));

  it("reports a missing klyro/proof unless it was not asked for", () => {
    expect(qualityGateGaps(gate(both), "owner")).toEqual(["klyro/proof not reported"]);
    expect(qualityGateGaps(gate(both), "owner", null, TWO)).toEqual([]);
  });

  it.each(TWO)("reports %s missing, failed or set by another login", (context) => {
    const rest = both.filter((s) => s.context !== context);
    expect(qualityGateGaps(gate(rest), "owner", null, TWO)).toEqual([`${context} not reported`]);
    expect(qualityGateGaps(gate([...rest, status(context, "failure")]), "owner", null, TWO)).toEqual([`${context} is failure`]);
    expect(qualityGateGaps(gate([...rest, status(context, "success", "mallory")]), "owner", null, TWO)).toEqual([`${context} was set by mallory, not owner`]);
  });

  it("names only the contexts asked for when the login is unknown or the App's runs are cut off", () => {
    expect(qualityGateGaps(gate(both), " ", null, TWO)).toEqual(TWO.map((c) => `${c} cannot be checked: the GitHub login is unknown`));
    expect(qualityGateGaps(gate(both, [], true), "owner", APP, TWO)).toEqual(
      TWO.map((c) => `${c} cannot be checked: the head has more check suites or runs from the App than Klyro reads`),
    );
  });

  it("refuses to check no context", () => {
    // @ts-expect-error an empty list is not allowed by the type either
    expect(() => qualityGateGaps(gate(both), "owner", null, [])).toThrow("the quality gate was asked to check no context");
  });

  it("never passes a name outside QUALITY_CONTEXTS that got past the type", () => {
    // @ts-expect-error the type allows only names from QUALITY_CONTEXTS
    expect(qualityGateGaps(gate(both), "owner", null, ["klyro/other"])).toEqual(["klyro/other not reported"]);
  });
});

describe("pullFacts", () => {
  const facts = [
    { fact: "Checks passed on the head commit aaaaaaa", source: "https://github.com/O/r/pull/10" },
    { fact: "A reviewer with write access approved this head, and no change request stands", source: "https://github.com/O/r/pull/10/files" },
    { fact: "GitHub reports the merge as clean, into the default branch main", source: "https://github.com/O/r/pull/10" },
  ];

  it("gives the three facts a merge question starts with, for a PR with no ticket", () => {
    expect(pullFacts(pullOf())).toEqual(facts);
    expect(mergeEvidence(pullFacts(pullOf()), [], "f", { files: ["build.ts"], capped: false })).toEqual([...facts, { fact: "Sensitive file: build.ts", source: "f" }]);
  });
});
