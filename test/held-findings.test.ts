import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import type { FindingComment, FindingThread, FindingThreadsRead, LinkedPull } from "../src/codehost/codehost.js";
import { Inbox } from "../src/decisions/inbox.js";
import { type Decision, postProblems } from "../src/decisions/model.js";
import { PasskeyStore } from "../src/decisions/passkey.js";
import { DecisionStore } from "../src/decisions/store.js";
import { EventBus } from "../src/events/bus.js";
import { fetchFindingThreads, postPullComment } from "../src/github/pulls.js";
import { Clerk, ESCALATE_MS, REVIEW_STUCK_MS } from "../src/pipeline/clerk.js";
import {
  acceptedFindingLine,
  findingHeadTag,
  findingQuestion,
  findingQuestionId,
  findingStuckPull,
  findingStuckText,
  findingLookup,
  findingStateFor,
  findingThreadFor,
  type HeldFinding,
  heldFindings,
  parseFindingQuestionId,
  recordAcceptedFinding,
  reviewerStates,
  signedMention,
} from "../src/pipeline/held-findings.js";
import { ClerkStateStore, escalationsOf, SENT_RETENTION_MS } from "../src/pipeline/state.js";
import { runDoctor } from "../src/doctor.js";
import { askAgain, askFinding } from "../src/pipeline/ask-again.js";
import { GATE_TAKES_BACK } from "../src/pipeline/finding-answers.js";
import { formatChangeRef, parseChangeRef, parseTicketRef } from "../src/refs.js";
import type { SessionView } from "../src/sessions/service.js";
import type { Ticket } from "../src/tickets/model.js";
import { DEFAULT_GATE_SOURCES, DEFAULT_SWITCHES } from "../src/tracks/registry.js";
import type { GitHubClient } from "../src/github/client.js";
import { unwrap } from "../src/markdown-lines.js";
import { FakeClock, fakeRunner, tempDir } from "./helpers.js";

const TRACK = "o/r#1";
const TICKET = "o/r#2";
const PR = "o/r#9";
const HEAD = "c".repeat(40);
const NEW_HEAD = "d".repeat(40);
const BOT = "klyro-worker-bee";
const ID = "2t2aze85fi6kj";
const HASH = "a1b2c3";
const WORKER = "klyro-worker-o-r-2";
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

const at = (minute: number) => new Date(Date.UTC(2026, 11, 10, 12, minute)).toISOString();
const rootBody = (options: { severity?: string; accept?: boolean; id?: string } = {}) =>
  [
    `<!-- zuke-ai-finding:${HASH}:${options.id ?? ID} -->`,
    `Finding \`${options.id ?? ID}\` · **${options.severity ?? "medium"}**`,
    "",
    "The cache key ignores the head",
    "",
    "A later push reads a stale entry.",
    "",
    ...(options.accept === false ? ["Reply to discuss."] : [`To accept it as intended, reply \`@klyro-worker-bee accept <reason>\`.`]),
  ].join("\n");
const root = (extra: Partial<FindingComment> = {}, options: Parameters<typeof rootBody>[0] = {}): FindingComment => ({ author: BOT, bot: true, body: rootBody(options), at: at(0), ...extra });
const outcome = (kind: string, minute: number, extra: Partial<FindingComment> = {}, hash = HASH): FindingComment => ({
  author: BOT,
  bot: true,
  body: `<!-- zuke-ai-outcome:${hash}:${ID}:${kind} -->\nThe finding stands.`,
  at: at(minute),
  ...extra,
});
const contest = (minute: number, extra: Partial<FindingComment> = {}): FindingComment => ({
  author: "owner",
  bot: false,
  body: "  Out of scope: the brief's ## Out of scope names it, see src/cache.ts:12  ",
  at: at(minute),
  ...extra,
});
const thread = (comments: FindingComment[], extra: Partial<FindingThread> = {}): FindingThread => ({ id: "PRRT_kwDO1", path: "src/cache.ts", line: 12, comments, ...extra });
/** The held fixture: a Bot root, the author's contest, then the root login's `upheld`, and its changes-requested review on the head. */
const read = (comments: FindingComment[] = [root(), contest(1), outcome("upheld", 2)], extra: Partial<FindingThreadsRead> = {}, threadExtra: Partial<FindingThread> = {}): FindingThreadsRead => ({
  author: "owner",
  headSha: HEAD,
  changesReviews: [{ author: BOT, bot: true, commit: HEAD, at: at(2) }],
  threads: [thread(comments, threadExtra)],
  comments: [],
  ...extra,
});

describe("heldFindings", () => {
  it("finds the held fixture with its fields", () => {
    expect(heldFindings(read())).toEqual([
      {
        id: ID,
        threadId: "PRRT_kwDO1",
        mention: "@klyro-worker-bee",
        severity: "medium",
        path: "src/cache.ts",
        line: 12,
        title: "The cache key ignores the head",
        reason: "Out of scope: the brief's ## Out of scope names it, see src/cache.ts:12",
        cites: "## Out of scope names it",
        contestBy: "owner",
        contestedAt: at(1),
      },
    ]);
  });

  it.each([
    ["a fixed outcome newer than the upheld one", read([root(), contest(1), outcome("upheld", 2), outcome("fixed", 3)])],
    ["the outcome by another login", read([root(), contest(1), outcome("upheld", 2, { author: "other-bot" })])],
    ["an outcome hash that differs from the root's", read([root(), contest(1), outcome("upheld", 2, {}, "ffff")])],
    ["a root that is not a Bot", read([root({ bot: false }), contest(1), outcome("upheld", 2)])],
    ["the only reply by another login", read([root(), contest(1, { author: "someone" }), outcome("upheld", 2)])],
    ["the reply newer than the upheld outcome", read([root(), outcome("upheld", 2), contest(3)])],
    ["a reply that starts with the accept command", read([root(), contest(1, { body: "@klyro-worker-bee accept 2t2aze85fi6kj fine" }), outcome("upheld", 2)])],
    ["the changes-requested review on an older commit", read(undefined, { changesReviews: [{ author: BOT, bot: true, commit: NEW_HEAD, at: at(2) }] })],
    ["no accept line in the root", read([root({}, { accept: false }), contest(1), outcome("upheld", 2)])],
  ])("finds nothing for %s", (_, fixture) => {
    expect(heldFindings(fixture)).toEqual([]);
  });

  it("gives an unknown severity for a word outside the set, and drops a path with a space or a backtick", () => {
    const [urgent] = heldFindings(read([root({}, { severity: "urgent" }), contest(1), outcome("upheld", 2)]));
    expect(urgent?.severity).toBe("unknown");
    expect(heldFindings(read(undefined, {}, { path: "src/a b.ts" }))[0]?.path).toBeUndefined();
    expect(heldFindings(read(undefined, {}, { path: "src/a`b.ts" }))[0]?.path).toBeUndefined();
  });
});

describe("findingThreadFor", () => {
  it("gives the thread's mention and newest outcome, and undefined for an id with no thread", () => {
    expect(findingThreadFor(read([root(), contest(1), outcome("upheld", 2), outcome("accepted", 4)]), ID)).toEqual({
      mention: "@klyro-worker-bee",
      severity: "medium",
      path: "src/cache.ts",
      line: 12,
      newestOutcome: "accepted",
    });
    expect(findingThreadFor(read(), "zzz")).toBeUndefined();
  });
});

/*
 * A finding with no thread: the AI reviewer's own PR comment, with its hidden
 * state block as `@zuke/ai` 2.19.0 writes it (state.js:111-114:
 * `<!-- zuke-ai-state[@<base64 name>]:<base64 JSON> -->`), its marker as the
 * whole first line (hosts/types.js:64-80) and its Commands panel
 * (report.js:254-271). The format is internal to that package; these fixtures
 * pin it by hand, so an upgrade that changes it fails here.
 */
const SID = "9k2m";
const GENERAL = "General review";
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const STORED = { id: SID, title: "T", severity: "high", status: "upheld", file: "src/a.ts", rationale: "R" };
const block = (findings: unknown, tag?: string) => `<!-- zuke-ai-state${tag === undefined ? "" : `@${b64(tag)}`}:${b64(JSON.stringify({ findings }))} -->`;
const COMMANDS = [
  "<details><summary>Commands</summary>",
  "",
  "| Say | What happens |",
  "| --- | --- |",
  "| `@klyro-worker-bee accept <id> <reason>` | Accepts a finding as intended for this pull request. |",
  "</details>",
];
const stateBody = (options: { name?: string; title?: string; commands?: string[]; blocks?: string[]; findings?: unknown[] } = {}) =>
  [
    `<!-- zuke-ai-review:${options.name ?? GENERAL} -->`,
    `## ${options.name ?? GENERAL}`,
    "",
    "| id | Severity | Title |",
    "| --- | --- | --- |",
    `| \`${SID}\` | high | ${options.title ?? "T"} |`,
    "",
    ...(options.commands ?? COMMANDS),
    "",
    ...(options.blocks ?? [block(options.findings ?? [STORED])]),
  ].join("\n");
const stateComment = (extra: Partial<FindingComment> = {}, options: Parameters<typeof stateBody>[0] = {}): FindingComment => ({
  author: BOT,
  bot: true,
  body: stateBody(options),
  at: at(10),
  ...extra,
});
const prContest = (minute: number, extra: Partial<FindingComment> = {}): FindingComment => ({
  author: "owner",
  bot: false,
  body: `${SID}: the brief's ## Out of scope names it`,
  at: at(minute),
  ...extra,
});
/** The held state fixture: no threads, the author's PR comment quoting the id, the Bot's review on the head, then its state comment. */
const stateRead = (comments: FindingComment[] = [prContest(5), stateComment()], extra: Partial<FindingThreadsRead> = {}): FindingThreadsRead => ({
  author: "owner",
  headSha: HEAD,
  changesReviews: [{ author: BOT, bot: true, commit: HEAD, at: at(8) }],
  threads: [],
  comments,
  ...extra,
});

describe("reviewerStates", () => {
  it("decodes the reviewer's comment", () => {
    expect(reviewerStates(stateRead([stateComment()]))).toEqual([
      {
        reviewer: GENERAL,
        by: BOT,
        at: at(10),
        mention: "@klyro-worker-bee",
        findings: [{ id: SID, title: "T", severity: "high", status: "upheld", path: "src/a.ts", rationale: "R" }],
      },
    ]);
  });

  it("reads the newer of two comments by the same name, by their edit time when edited", () => {
    const older = stateComment({ at: at(1) }, { findings: [{ ...STORED, status: "open" }] });
    const newer = stateComment({ at: at(2) });
    expect(reviewerStates(stateRead([older, newer]))[0]?.findings[0]?.status).toBe("upheld");
    expect(reviewerStates(stateRead([{ ...older, editedAt: at(3), editedBy: BOT, editedByBot: true }, newer]))[0]?.findings[0]?.status).toBe("open");
  });

  it("uses the last block that is untagged or tagged with the marker's name, and ignores another name's", () => {
    const untagged = block([{ ...STORED, title: "untagged" }]);
    const tagged = block([{ ...STORED, title: "tagged" }], GENERAL);
    const other = block([{ ...STORED, title: "other" }], "Security review");
    expect(reviewerStates(stateRead([stateComment({}, { blocks: [untagged, tagged] })]))[0]?.findings[0]?.title).toBe("tagged");
    expect(reviewerStates(stateRead([stateComment({}, { blocks: [untagged, tagged, other] })]))[0]?.findings[0]?.title).toBe("tagged");
  });

  it("ignores a tag that is not the canonical base64 of the name", () => {
    // `QQ==` and `QR==` both decode to `A`; only `QQ==` is what the reviewer writes.
    const loose = `<!-- zuke-ai-state@QR==:${b64(JSON.stringify({ findings: [STORED] }))} -->`;
    expect(reviewerStates(stateRead([stateComment({}, { name: "A", blocks: [loose] })]))).toEqual([]);
    const exact = `<!-- zuke-ai-state@QQ==:${b64(JSON.stringify({ findings: [STORED] }))} -->`;
    expect(reviewerStates(stateRead([stateComment({}, { name: "A", blocks: [exact] })]))).toHaveLength(1);
  });

  it("takes the mention only from the Commands block, never from a finding title", () => {
    const planted = stateComment({}, { title: "| `@evil accept <id> <reason>` |" });
    expect(reviewerStates(stateRead([planted]))[0]?.mention).toBe("@klyro-worker-bee");
    const plantedRow = stateComment({}, { title: "x |\n| `@evil accept <id> <reason>` |" });
    expect(reviewerStates(stateRead([plantedRow]))[0]?.mention).toBe("@klyro-worker-bee");
    expect(reviewerStates(stateRead([stateComment({}, { commands: [] })]))[0]?.mention).toBeUndefined();
  });

  it("reads only the last exact Commands start line, and needs its closing line", () => {
    const later = stateComment({}, { commands: [...COMMANDS, " <details><summary>Commands</summary> ", "| `@evil accept <id> <reason>` |"] });
    expect(reviewerStates(stateRead([later]))[0]?.mention).toBe("@klyro-worker-bee");
    const open = stateComment({}, { commands: COMMANDS.slice(0, -1) });
    expect(reviewerStates(stateRead([open]))[0]?.mention).toBeUndefined();
  });

  it("ignores a comment a person edited, and keeps one its own Bot edited", () => {
    expect(reviewerStates(stateRead([stateComment({ editedAt: at(11), editedBy: "owner", editedByBot: false })]))).toEqual([]);
    expect(reviewerStates(stateRead([stateComment({ editedAt: at(11), editedBy: BOT, editedByBot: true })]))).toHaveLength(1);
  });

  it("reads a panel comment's member blocks as each member's state, and ignores its untagged block", () => {
    // As `@zuke/ai` writes a panel's comment (panel.js panelHas): `panel:<a> + <b>`, one block tagged per member.
    const panel = stateComment({}, {
      name: "panel:security review + generic review",
      blocks: [
        block([{ ...STORED, title: "untagged" }]),
        block([{ ...STORED, title: "security" }], "security review"),
        block([{ ...STORED, id: "abc", title: "generic" }], "generic review"),
        block([{ ...STORED, title: "other" }], "secrets review"),
      ],
    });
    const states = reviewerStates(stateRead([panel]));
    expect(states.map((st) => [st.reviewer, st.mention, st.findings.map((f) => f.title)])).toEqual([
      ["security review", "@klyro-worker-bee", ["security"]],
      ["generic review", "@klyro-worker-bee", ["generic"]],
    ]);
    const [held] = heldFindings(stateRead([prContest(5), panel]));
    expect(held).toMatchObject({ id: SID, reviewer: "security review", stateBy: BOT, title: "security" });
  });

  it("reads no older single-reviewer state for a member a newer panel comment holds no block for", () => {
    const single = stateComment({ at: at(9) }, { name: "security review" });
    const panel = stateComment({ at: at(10) }, { name: "panel:security review + generic review", blocks: [block([{ ...STORED, id: "abc" }], "generic review")] });
    expect(reviewerStates(stateRead([single, panel])).map((st) => st.reviewer)).toEqual(["generic review"]);
    expect(heldFindings(stateRead([prContest(5), single, panel]))).toEqual([]);
  });

  it("gives no state for a panel comment with only untagged or non-member blocks", () => {
    const panel = stateComment({}, { name: "panel:security review + generic review", blocks: [block([STORED]), block([STORED], "panel:security review + generic review")] });
    expect(reviewerStates(stateRead([panel]))).toEqual([]);
  });

  it("gives no state for a comment edited by an editor GitHub does not name", () => {
    expect(reviewerStates(stateRead([stateComment({ editedAt: at(11) })]))).toEqual([]);
    expect(reviewerStates(stateRead([stateComment({ editedAt: at(11), editedBy: BOT, editedByBot: false })]))).toEqual([]);
  });

  it("gives no state for a reviewer whose newest comment a person edited, rather than an older one", () => {
    const older = stateComment({ at: at(1) });
    const edited = stateComment({ at: at(2), editedAt: at(3), editedBy: "owner", editedByBot: false }, { findings: [{ ...STORED, status: "dismissed" }] });
    expect(reviewerStates(stateRead([older, edited]))).toEqual([]);
    expect(heldFindings(stateRead([prContest(0), older, edited], { changesReviews: [{ author: BOT, bot: true, commit: HEAD, at: at(0) }] }))).toEqual([]);
  });

  it.each([
    ["invalid base64", "<!-- zuke-ai-state:=a=b -->"],
    ["bytes that are not UTF-8", "<!-- zuke-ai-state://// -->"],
    ["JSON that does not parse", `<!-- zuke-ai-state:${b64("{nope")} -->`],
    ["findings that are not an array", `<!-- zuke-ai-state:${b64(JSON.stringify({ findings: { id: SID } }))} -->`],
  ])("gives no state for a block with %s", (_, bad) => {
    expect(reviewerStates(stateRead([stateComment({}, { blocks: [bad] })]))).toEqual([]);
  });

  it("drops a finding with a bad id or status, and keeps the rest of the block", () => {
    const findings = [{ ...STORED, id: "9K2M!" }, { ...STORED, id: "abc", status: "held" }, STORED];
    expect(reviewerStates(stateRead([stateComment({}, { findings })]))[0]?.findings.map((f) => f.id)).toEqual([SID]);
  });

  it("gives an unknown severity outside the set, and drops an unsafe path or a non-string rationale", () => {
    const [f] = reviewerStates(stateRead([stateComment({}, { findings: [{ ...STORED, severity: "urgent", file: "a b.ts", rationale: 3 }] })]))[0]?.findings ?? [];
    expect(f).toEqual({ id: SID, title: "T", severity: "unknown", status: "upheld" });
  });

  it("ignores a marker comment by a person, and a Bot comment whose marker is not its first line", () => {
    expect(reviewerStates(stateRead([stateComment({ bot: false, author: "owner" })]))).toEqual([]);
    expect(reviewerStates(stateRead([stateComment({ body: `Hi\n${stateBody()}` })]))).toEqual([]);
  });
});

describe("heldFindings through the reviewer's state", () => {
  it("finds the held state fixture with its fields", () => {
    expect(heldFindings(stateRead())).toEqual([
      {
        id: SID,
        mention: "@klyro-worker-bee",
        severity: "high",
        path: "src/a.ts",
        title: "T",
        reason: `${SID}: the brief's ## Out of scope names it`,
        cites: "## Out of scope names it",
        contestBy: "owner",
        contestedAt: at(5),
        reviewer: GENERAL,
        stateBy: BOT,
        rationale: "R",
      },
    ]);
  });

  it.each([
    ["a stored status of open", stateRead([prContest(5), stateComment({}, { findings: [{ ...STORED, status: "open" }] })])],
    ["the contest newer than the state comment", stateRead([stateComment(), prContest(11)])],
    ["the contest by another login", stateRead([prContest(5, { author: "someone" }), stateComment()])],
    ["a contest that starts with the accept command", stateRead([prContest(5, { body: `@klyro-worker-bee accept ${SID} fine` }), stateComment()])],
    ["a contest that starts with the accept command in another case", stateRead([prContest(5, { body: `@Klyro-Worker-Bee ACCEPT ${SID} fine` }), stateComment()])],
    ["the only author comment starting with a reviewer marker", stateRead([prContest(5, { body: `<!-- zuke-ai-x --> ${SID}` }), stateComment()])],
    ["the review on an older commit", stateRead(undefined, { changesReviews: [{ author: BOT, bot: true, commit: NEW_HEAD, at: at(8) }] })],
    ["the review newer than the state comment", stateRead(undefined, { changesReviews: [{ author: BOT, bot: true, commit: HEAD, at: at(12) }] })],
    ["the review by another Bot", stateRead(undefined, { changesReviews: [{ author: "other-bot", bot: true, commit: HEAD, at: at(8) }] })],
    ["no Commands row", stateRead([prContest(5), stateComment({}, { commands: [] })])],
    ["a state comment by a person", stateRead([prContest(5), stateComment({ author: "owner", bot: false })])],
    ["a contest that quotes the id only inside a longer word", stateRead([prContest(5, { body: `see x${SID}z and ab${SID}` }), stateComment()])],
  ])("finds nothing for %s", (_, fixture) => {
    expect(heldFindings(fixture).filter((f) => f.id === SID)).toEqual([]);
  });

  it("finds it when the contest's login differs from the PR author's only in case", () => {
    expect(heldFindings(stateRead([prContest(5, { author: "OWNER" }), stateComment()]))).toHaveLength(1);
  });

  it("gives only the thread finding when the finding also has a thread", () => {
    const threadRoot = root({}, { id: SID });
    const threaded = stateRead(undefined, {
      threads: [thread([threadRoot, contest(1), { ...outcome("upheld", 2), body: `<!-- zuke-ai-outcome:${HASH}:${SID}:upheld -->` }])],
    });
    const found = heldFindings(threaded).filter((f) => f.id === SID);
    expect(found).toHaveLength(1);
    expect(found[0]?.threadId).toBe("PRRT_kwDO1");
  });
});

const FINDING = heldFindings(read())[0] as HeldFinding;
const STATE_FINDING = heldFindings(stateRead())[0] as HeldFinding;
/** The state the reviewer stores for the thread's finding. */
const THREAD_STORED = { ...STORED, id: ID, title: "state title", file: "src/state.ts" };
const OLD_REVIEW = [{ author: BOT, bot: true, commit: NEW_HEAD, at: at(2) }];
/**
 * Held only through the stored state: the thread's newest outcome is
 * `reopened`, the change request is on another head, and the reviewer's
 * state comment (10) is newer than the contest (3) and the head commit (6).
 */
const lateRead = (extra: Partial<FindingThreadsRead> = {}, comments: FindingComment[] = [root(), contest(1), outcome("reopened", 2), contest(3)]): FindingThreadsRead =>
  read(comments, { headCommittedAt: at(6), changesReviews: OLD_REVIEW, comments: [stateComment({}, { findings: [THREAD_STORED] })], ...extra });
/** The same for a finding with no thread: contest (5), head commit (6), state comment (10). */
const lateStateRead = (extra: Partial<FindingThreadsRead> = {}): FindingThreadsRead =>
  stateRead(undefined, { headCommittedAt: at(6), changesReviews: OLD_REVIEW, ...extra });

describe("heldFindings through a state newer than the head commit", () => {
  it("finds a thread's finding whose newest outcome is reopened, with the thread's own facts", () => {
    expect(heldFindings(lateRead())).toEqual([
      {
        ...FINDING,
        contestedAt: at(3),
        stateAfterHead: true,
        reviewer: GENERAL,
        stateBy: BOT,
        rationale: "R",
      },
    ]);
  });

  it("finds it once when the thread has an upheld reply and the change request is on an older head", () => {
    const held = heldFindings(lateRead({}, [root(), contest(1), outcome("upheld", 2)]));
    expect(held.map((f) => [f.id, f.threadId, f.stateAfterHead])).toEqual([[ID, "PRRT_kwDO1", true]]);
  });

  it("keeps today's rules first when they hold too", () => {
    expect(heldFindings(lateRead({ changesReviews: [{ author: BOT, bot: true, commit: HEAD, at: at(2) }] }, [root(), contest(1), outcome("upheld", 2)]))).toEqual([FINDING]);
  });

  const settledAfter = (kind: string, minute: number) => lateRead({}, [root(), contest(1), outcome("reopened", 2), contest(3), outcome(kind, minute)]);
  it.each([
    ["the state's comment older than the head commit", lateRead({ headCommittedAt: at(11) })],
    ["no head commit date", (({ headCommittedAt: _date, ...rest }) => rest)(lateRead())],
    ["a head commit date that is not a date", lateRead({ headCommittedAt: "yesterday" })],
    ["a state that stores the id as open", lateRead({ comments: [stateComment({}, { findings: [{ ...THREAD_STORED, status: "open" }] })] })],
    ["the contest newer than the state's comment", lateRead({}, [root(), contest(1), outcome("reopened", 2), contest(11)])],
    ["no contest", lateRead({}, [root(), outcome("reopened", 2)])],
    ["no change request by the Bot", lateRead({ changesReviews: [] })],
    ["the change request by another login", lateRead({ changesReviews: [{ author: "other-bot", bot: true, commit: NEW_HEAD, at: at(2) }] })],
    ["the change request by an account that is not a Bot", lateRead({ changesReviews: [{ author: BOT, bot: false, commit: NEW_HEAD, at: at(2) }] })],
    ["the state's comment by another login", lateRead({ comments: [stateComment({ author: "other-bot" }, { findings: [THREAD_STORED] })] })],
    ["a fixed outcome newer than the state's comment", settledAfter("fixed", 11)],
    ["a fixed outcome at the time of the state's comment", settledAfter("fixed", 10)],
    ["an accepted outcome older than the state's comment", settledAfter("accepted", 9)],
    ["a dismissed outcome older than the state's comment", settledAfter("dismissed", 9)],
  ])("finds nothing for %s", (_, fixture) => {
    expect(heldFindings(fixture)).toEqual([]);
  });

  it("still finds it when a fixed outcome is older than the state's comment", () => {
    expect(heldFindings(settledAfter("fixed", 9)).map((f) => f.threadId)).toEqual(["PRRT_kwDO1"]);
  });

  it("still finds it when another Bot's newer state stores the id as open", () => {
    const other = stateComment({ author: "other-bot", at: at(12) }, { name: "Other review", findings: [{ ...THREAD_STORED, status: "open" }] });
    const held = heldFindings(lateRead({ comments: [stateComment({}, { findings: [THREAD_STORED] }), other] }));
    expect(held.map((f) => [f.threadId, f.stateBy])).toEqual([["PRRT_kwDO1", BOT]]);
  });

  it("finds a finding with no thread, with the change request on an older head", () => {
    expect(heldFindings(lateStateRead())).toEqual([{ ...STATE_FINDING, stateAfterHead: true }]);
  });

  it("finds nothing with no thread when the state's comment is older than the head commit", () => {
    expect(heldFindings(lateStateRead({ headCommittedAt: at(11) }))).toEqual([]);
  });
});

describe("findingStateFor and findingLookup", () => {
  it("gives the newest state's facts, and prefers the thread", () => {
    expect(findingStateFor(stateRead(), SID)).toEqual({ mention: "@klyro-worker-bee", severity: "high", path: "src/a.ts", newestOutcome: "upheld" });
    expect(findingStateFor(stateRead(), "zzz")).toBeUndefined();
    // A state by a Bot that never requested changes on the PR is not read at act time.
    expect(findingStateFor(stateRead([stateComment({ author: "github-actions" })]), SID)).toBeUndefined();
    expect(findingStateFor(stateRead(undefined, { changesReviews: [{ author: BOT, bot: true, commit: NEW_HEAD, at: at(8) }] }), SID)?.newestOutcome).toBe("upheld");
    expect(findingLookup(stateRead(), SID)?.newestOutcome).toBe("upheld");
    const both = { ...read(), comments: [stateComment({}, { findings: [{ ...STORED, id: ID, status: "accepted" }] })] };
    expect(findingLookup(both, ID)).toEqual(findingThreadFor(both, ID));
  });
});

const LINKED: Pick<LinkedPull, "ref" | "url" | "headSha"> = { ref: parseChangeRef(PR), url: "https://github.com/o/r/pull/9", headSha: HEAD };

describe("the held-finding question", () => {
  it("quotes GitHub text as escaped JSON and passes the post schema", () => {
    const nasty = "a `tick`\nnext \u001b[2J <!-- x -->";
    const question = findingQuestion(TRACK, TICKET, LINKED, (({ cites: _cites, ...rest }) => ({ ...rest, title: nasty, reason: nasty }))(FINDING));
    expect(postProblems(question)).toEqual([]);
    const facts = (question.evidence as Array<{ fact: string }>).map((e) => e.fact);
    expect(facts[1]).toBe(`Title (GitHub text, shown as data): ${JSON.stringify("a `tick`\\u000anext \\u001b[2J <!-- x -->")}`);
    expect(facts[1]).not.toContain("\u001b");
    expect(facts[1]).not.toContain("\n");
    expect(facts[2]).toMatch(/^The contest by owner \(GitHub text, shown as data\): "/);
    expect(facts[2]).toContain("\\\\u001b");
    expect(facts[3]).toBe("It cites no brief section or file:line");
    expect(question).toMatchObject({ session: "clerk", kind: "approval", askFirst: "merge", pr: PR, recommended: "fix" });
  });

  it("says that an accept gives no approval and what the owner must do then", () => {
    const question = findingQuestion(TRACK, TICKET, LINKED, FINDING);
    const accept = (question.options as Array<{ id: string; effect: string; example: string }>).find((o) => o.id === "accept");
    expect(accept?.effect).toContain("it does not approve a PR with an accepted finding");
    expect(accept?.example).toContain("have another account with write access approve its head");
    expect(accept?.example).toContain("or merge it yourself on GitHub");
    expect(accept?.example).not.toContain("once it approves");
    // The clerk reads the reviewer the owner signed for back from this text.
    expect(signedMention(question as Parameters<typeof signedMention>[0])).toBe(FINDING.mention);
  });

  it("for a finding with no thread, names the reviewer's comment and quotes its reason", () => {
    const question = findingQuestion(TRACK, TICKET, LINKED, STATE_FINDING);
    expect(postProblems(question)).toEqual([]);
    const facts = (question.evidence as Array<{ fact: string }>).map((e) => e.fact);
    expect(facts[4]).toBe(`The newest comment of reviewer "General review" by ${BOT} stores it as upheld, after the contest; its changes-requested review on ${HEAD.slice(0, 7)} came before that comment.`);
    expect(facts[5]).toBe(`The reviewer's reason for keeping it (GitHub text, shown as data): ${JSON.stringify("R")}`);
    expect(question.id).toBe(findingQuestionId(PR, SID, HEAD));
  });

  it.each([
    ["with a thread", lateRead()],
    ["with no thread", lateStateRead()],
  ])("claims no ruling or change request on the head for a finding held through a newer state, %s", (_, fixture) => {
    const [held] = heldFindings(fixture);
    const question = findingQuestion(TRACK, TICKET, LINKED, held as HeldFinding);
    expect(postProblems(question)).toEqual([]);
    const sha7 = HEAD.slice(0, 7);
    expect(question.why).toBe(`The AI review keeps finding ${held?.id} on ${PR} after the worker contested it. Only you can accept a finding; until you decide, the PR stays at changes requested.`);
    const facts = (question.evidence as Array<{ fact: string }>).map((e) => e.fact);
    expect(facts.slice(4)).toEqual([
      `The newest summary comment of reviewer "General review" by ${BOT} stores it as upheld. That comment is newer than the worker's contest and the head commit ${sha7}, by the date that commit gives itself. The reviewer has requested changes on this PR, and the PR is still at changes requested.`,
      `The reviewer's reason for keeping it (GitHub text, shown as data): ${JSON.stringify("R")}`,
    ]);
    expect(question.recommendedBecause).not.toContain("weighed the contest");
  });

  it("quotes a no-thread finding's title and reason as escaped JSON", () => {
    const nasty = "a `tick`\nnext \u001b[2J <!-- x -->";
    const question = findingQuestion(TRACK, TICKET, LINKED, { ...STATE_FINDING, title: nasty, rationale: nasty });
    expect(postProblems(question)).toEqual([]);
    const facts = (question.evidence as Array<{ fact: string }>).map((e) => e.fact);
    const quoted = JSON.stringify("a `tick`\\u000anext \\u001b[2J <!-- x -->");
    expect(facts[1]).toBe(`Title (GitHub text, shown as data): ${quoted}`);
    expect(facts[5]).toBe(`The reviewer's reason for keeping it (GitHub text, shown as data): ${quoted}`);
    for (const fact of facts) {
      expect(fact).not.toContain("\u001b");
      expect(fact).not.toContain("\n");
    }
    for (const text of ["`tick`", "<!--"]) expect(facts.filter((f) => f.includes(text))).toHaveLength(2);
  });

  it("stays within the fact limit for a contest of quotes and control characters", () => {
    const question = findingQuestion(TRACK, TICKET, LINKED, { ...FINDING, reason: "\u0001\"".repeat(600) });
    expect(postProblems(question)).toEqual([]);
  });

  it("has an id that parses back to the finding and head tag, and differs per head", () => {
    const id = findingQuestionId("o/r#5", "abc", "f".repeat(40));
    expect(parseFindingQuestionId(id)).toEqual({ findingId: "abc", headTag: findingHeadTag("o/r#5", "f".repeat(40)) });
    expect(parseFindingQuestionId(`${id}-2`)?.findingId).toBe("abc");
    expect(findingQuestionId("o/r#5", "abc", "e".repeat(40))).not.toBe(id);
    expect(parseFindingQuestionId("accept-x")).toBeUndefined();
  });

  it("names the PR in the stuck text, and reads it back", () => {
    const text = findingStuckText("o/r#5", "finding-abc-0123456789", "abc");
    expect(text.startsWith("o/r#5: Klyro could not finish acting")).toBe(true);
    expect(text).toContain("`finding-abc-0123456789`");
    expect(formatChangeRef(findingStuckPull(text) ?? parseChangeRef("x/y#1"))).toBe("o/r#5");
    expect(findingStuckPull("o/r#5: something else")).toBeUndefined();
  });
});

/** A reply about the thread's finding that says it was fixed, as `klyro change reply --fixed` posts it. */
const THREAD_MARK = "<!-- klyro:reply-fixed -->";
const markFor = (id: string) => `<!-- klyro:reply-fixed:${id} -->`;
const fixReply = (minute: number, body = `Fixed in abc1234\n\n${THREAD_MARK}`, extra: Partial<FindingComment> = {}) => contest(minute, { body, ...extra });
const fixComment = (minute: number, body = `Fixed in abc1234\n\n${markFor(SID)}`, extra: Partial<FindingComment> = {}) => prContest(minute, { body, ...extra });

describe("a reply marked as a fix", () => {
  const inThread = (...replies: FindingComment[]) => heldFindings(read([root(), ...replies, outcome("upheld", 5)]));
  const inComment = (...replies: FindingComment[]) => heldFindings(stateRead([...replies, stateComment()]));

  it.each<[string, string]>([
    ["the mark at its end", `Fixed in abc1234\n\n${THREAD_MARK}`],
    ["CRLF line ends", `Fixed in abc1234\r\n\r\n${THREAD_MARK}\r\n`],
    ["blank lines after the mark", `Fixed in abc1234\n\n${THREAD_MARK}\n\n  \n`],
    ["the mark above one with an id", `Fixed in abc1234\n\n${THREAD_MARK}\n${markFor("abc")}`],
  ])("is known in a thread by %s, which the reason leaves out", (_, body) => {
    const [held, ...rest] = inThread(fixReply(1, body));
    expect(rest).toEqual([]);
    expect(held).toMatchObject({ id: ID, saidFixed: true, reason: "Fixed in abc1234" });
    expect(held).not.toHaveProperty("cites");
  });

  it("is known in a PR comment by the finding's own id, also with CRLF and with blank lines after it", () => {
    for (const body of [`Done\n\n${markFor(SID)}`, `Done\r\n\r\n${markFor(SID)}\r\n`, `Done\n\n${markFor("abc")}\n${markFor(SID)}\n\n`]) {
      const [held] = inComment(fixComment(5, body));
      expect(held).toMatchObject({ id: SID, saidFixed: true, reason: "Done" });
      // The id starts with a digit, so the mark itself would read as a file:line.
      expect(held).not.toHaveProperty("cites");
    }
  });

  it.each<[string, string]>([
    ["no mark", "Out of scope"],
    ["only the words of a fix", "Fixed in abc1234"],
    ["a quoted mark", `Fixed\n\n> ${THREAD_MARK}`],
    ["an indented mark", `Fixed\n\n  ${THREAD_MARK}`],
    ["a mark inside a sentence", `I add ${THREAD_MARK}`],
    ["a mark followed by more text", `Fixed\n\n${THREAD_MARK}\n\nOr is it out of scope?`],
    ["only the form with an id", `Fixed\n\n${markFor(ID)}`],
    ["a mark above a line that is none", `Fixed\n${THREAD_MARK}\n\n${markFor(ID)}`],
  ])("is not seen in a thread reply with %s", (_, body) => {
    const [held] = inThread(fixReply(1, body));
    expect(held?.id).toBe(ID);
    expect(held).not.toHaveProperty("saidFixed");
  });

  it.each<[string, string]>([
    ["a mark for another finding only", `${SID}: out of scope\n\n${markFor("abc")}`],
    ["the form without an id", `${SID}: fixed\n\n${THREAD_MARK}`],
    ["a quoted mark", `Fixed\n\n> ${markFor(SID)}`],
    ["a mark followed by more text", `${markFor(SID)}\nOr not`],
  ])("is not seen in a PR comment with %s", (_, body) => {
    const [held] = inComment(fixComment(5, body));
    expect(held?.id).toBe(SID);
    expect(held).not.toHaveProperty("saidFixed");
  });

  it("goes by the newest reply, in a thread and in PR comments", () => {
    for (const held of [inThread(fixReply(1), contest(2)), inComment(fixComment(4), prContest(5))]) {
      expect(held).toHaveLength(1);
      expect(held[0]).not.toHaveProperty("saidFixed");
    }
    for (const held of [inThread(contest(1), fixReply(2)), inComment(prContest(4), fixComment(5))]) expect(held[0]?.saidFixed).toBe(true);
  });

  it.each([["another login", { author: "someone" }], ["a Bot", { bot: true }]])("counts for nothing by %s", (_, extra) => {
    for (const held of [inThread(contest(1), fixReply(2, undefined, extra)), inComment(prContest(4), fixComment(5, undefined, extra))]) {
      expect(held).toHaveLength(1);
      expect(held[0]).not.toHaveProperty("saidFixed");
      expect(held[0]?.reason).not.toContain("Fixed in");
    }
  });

  it("marks one finding of a PR comment that contests another, whose reason and cites hold none of the mark", () => {
    const findings = [{ ...STORED, id: "abc" }, { ...STORED, id: "9def" }];
    const held = heldFindings(stateRead([prContest(5, { body: `abc is out of scope\n\n${markFor("9def")}` }), stateComment({}, { findings })]));
    expect(held.map((f) => [f.id, f.saidFixed, f.reason, f.cites])).toEqual([
      ["abc", undefined, "abc is out of scope", undefined],
      ["9def", true, "abc is out of scope", undefined],
    ]);
  });
});

describe("the question about a finding the worker marked as fixed", () => {
  const sha7 = HEAD.slice(0, 7);
  const LATE = (by: string) => `The newest summary comment of reviewer "General review" by ${BOT} stores it as upheld. That comment is newer than ${by} and the head commit ${sha7}, by the date that commit gives itself. The reviewer has requested changes on this PR, and the PR is still at changes requested.`;
  const RATIONALE = 'The reviewer\'s reason for keeping it (GitHub text, shown as data): "R"';

  it.each<[string, FindingThreadsRead, string, string[]]>([
    ["in a thread", read([root(), fixReply(1), outcome("upheld", 2)]), `The AI review upheld finding ${ID} on ${PR} at ${sha7}`, [`The reviewer's newest reply in thread PRRT_kwDO1 marks it upheld, after the worker's reply; its changes-requested review is on ${sha7}.`]],
    ["with no thread", stateRead([fixComment(5), stateComment()]), `The AI review upheld finding ${SID} on ${PR} at ${sha7}`, [`The newest comment of reviewer "General review" by ${BOT} stores it as upheld, after the worker's reply; its changes-requested review on ${sha7} came before that comment.`, RATIONALE]],
    ["in a thread, by the stored state only", lateRead({}, [root(), fixReply(1), outcome("reopened", 2), fixReply(3)]), `The AI review keeps finding ${ID} on ${PR}`, [LATE("the worker's reply"), RATIONALE]],
    ["with no thread, by the stored state only", lateStateRead({ comments: [fixComment(5), stateComment()] }), `The AI review keeps finding ${SID} on ${PR}`, [LATE("the worker's reply"), RATIONALE]],
  ])("speaks of a reply and never of a contest, for one held %s", (_, fixture, first, last) => {
    const question = findingQuestion(TRACK, TICKET, LINKED, heldFindings(fixture)[0] as HeldFinding);
    expect(postProblems(question)).toEqual([]);
    expect(question.why).toBe(`${first} after the worker marked it as fixed. Only you can accept a finding; until you decide, the PR stays at changes requested.`);
    expect(question.recommendedBecause).toBe("The worker tried to fix it, and the reviewer still keeps the finding. Accept only when the reason to leave it matches your brief or an earlier decision of yours.");
    const facts = (question.evidence as Array<{ fact: string }>).map((e) => e.fact);
    expect(facts.slice(2)).toEqual(['The reply by owner, marked as a fix (GitHub text, shown as data): "Fixed in abc1234"', "It cites no brief section or file:line", ...last]);
    expect([question.why, question.recommendedBecause, ...facts].join("\n")).not.toContain("contest");
    expect(JSON.stringify(question)).not.toContain("reply-fixed");
  });

  it("keeps every word for a contested finding", () => {
    const question = findingQuestion(TRACK, TICKET, LINKED, FINDING);
    expect(question.why).toBe(`The AI review upheld finding ${ID} on ${PR} at ${sha7} after the worker contested it. Only you can accept a finding; until you decide, the PR stays at changes requested.`);
    expect(question.recommendedBecause).toBe("The reviewer weighed the contest and kept the finding. Accept only when the worker's reason matches your brief or an earlier decision of yours.");
    expect((question.evidence as Array<{ fact: string }>)[2]?.fact).toBe(`The contest by owner (GitHub text, shown as data): ${JSON.stringify(FINDING.reason)}`);
  });
});

describe("recordAcceptedFinding", () => {
  const line = acceptedFindingLine(ID, "medium", { path: "src/cache.ts", line: 12 }, "finding-x-0123456789");
  it("adds the section when it is missing", () => {
    expect(recordAcceptedFinding("Body.\n", line, "finding-x-0123456789")).toBe(`Body.\n\n## Reviewed decisions and accepted edge cases\n\n${line}\n`);
  });
  it("inserts at the end of the section, before a following heading", () => {
    const body = "Top\n\n## Reviewed decisions and accepted edge cases\n\n- earlier\n\n## Rollback\n\nRevert.";
    expect(recordAcceptedFinding(body, line, "finding-x-0123456789")).toBe(`Top\n\n## Reviewed decisions and accepted edge cases\n\n- earlier\n${line}\n\n## Rollback\n\nRevert.`);
  });
  it("leaves a body that already names the decision", () => {
    const body = "x `finding-x-0123456789` y";
    expect(recordAcceptedFinding(body, line, "finding-x-0123456789")).toBe(body);
  });
  it("writes the line with the place, or without one", () => {
    expect(line).toBe("- `2t2aze85fi6kj` (medium, `src/cache.ts:12`): accepted as intended by the owner in Klyro decision `finding-x-0123456789`.");
    expect(acceptedFindingLine(ID, "low", {}, "d")).toBe("- `2t2aze85fi6kj` (low): accepted as intended by the owner in Klyro decision `d`.");
  });
});

describe("GitHub reads and writes", () => {
  it("reads threads in one query, dropping unsafe ids and threads with more comments than read", async () => {
    const queries: string[] = [];
    const client = {
      graphql: async (query: string) => {
        queries.push(query);
        return {
          repository: {
            pullRequest: {
              author: { login: "owner" },
              headRefOid: HEAD,
              commits: { nodes: [{ commit: { oid: HEAD, committedDate: at(1) } }] },
              reviews: { nodes: [{ author: { __typename: "Bot", login: BOT }, commit: { oid: HEAD }, submittedAt: at(2) }, null] },
              comments: {
                nodes: [
                  { author: { __typename: "Bot", login: BOT }, editor: null, body: "s", createdAt: at(3), lastEditedAt: null },
                  null,
                  { author: null, editor: { __typename: "User", login: "someone" }, body: null, createdAt: at(4), lastEditedAt: at(5) },
                  { author: { __typename: "Bot", login: BOT }, editor: { __typename: "Bot", login: BOT }, body: "t", createdAt: at(6), lastEditedAt: at(7) },
                ],
              },
              reviewThreads: {
                nodes: [
                  { id: "PRRT_1", path: "a.ts", line: 3, comments: { totalCount: 2, nodes: [{ author: { __typename: "Bot", login: BOT }, body: "b", createdAt: at(0) }, { author: null, body: null, createdAt: at(1) }] } },
                  { id: "bad id", path: null, line: null, comments: { totalCount: 0, nodes: [] } },
                  { id: "PRRT_2", path: null, line: null, comments: { totalCount: 101, nodes: [] } },
                ],
              },
            },
          },
        };
      },
    } as unknown as GitHubClient;
    const got = await fetchFindingThreads(client, parseChangeRef(PR));
    expect(queries).toHaveLength(1);
    expect(got).toEqual({
      author: "owner",
      headSha: HEAD,
      headCommittedAt: at(1),
      changesReviews: [{ author: BOT, bot: true, commit: HEAD, at: at(2) }],
      threads: [
        {
          id: "PRRT_1",
          path: "a.ts",
          line: 3,
          comments: [
            { author: BOT, bot: true, body: "b", at: at(0) },
            { author: "", bot: false, body: "", at: at(1) },
          ],
        },
      ],
      comments: [
        { author: BOT, bot: true, body: "s", at: at(3) },
        { author: "", bot: false, body: "", at: at(4), editedAt: at(5), editedBy: "someone", editedByBot: false },
        { author: BOT, bot: true, body: "t", at: at(6), editedAt: at(7), editedBy: BOT, editedByBot: true },
      ],
    });
    expect(queries[0]).toContain("comments(last: 100) { nodes { author { __typename login } editor { __typename login } body createdAt lastEditedAt } pageInfo { hasPreviousPage } }");
    expect(queries[0]).toContain("commits(last: 1) { nodes { commit { oid committedDate } } }");
  });

  it.each([
    ["the response has no commit", { nodes: [] }],
    ["the last commit is not the head", { nodes: [{ commit: { oid: NEW_HEAD, committedDate: at(1) } }] }],
  ])("leaves the head commit's date out when %s", async (_, commits) => {
    const pullRequest = { author: { login: "owner" }, headRefOid: HEAD, commits, reviews: null, reviewThreads: null, comments: null };
    const client = { graphql: async () => ({ repository: { pullRequest } }) } as unknown as GitHubClient;
    const got = await fetchFindingThreads(client, parseChangeRef(PR));
    expect(got.headSha).toBe(HEAD);
    expect(got).not.toHaveProperty("headCommittedAt");
  });

  it("posts a PR comment as an issue comment on the PR's number", async () => {
    const calls: unknown[] = [];
    const client = { rest: { issues: { createComment: async (params: unknown) => calls.push(params) } } } as unknown as GitHubClient;
    await postPullComment(client, parseChangeRef(PR), "hi");
    expect(calls).toEqual([{ owner: "o", repo: "r", issue_number: 9, body: "hi" }]);
  });
});

const ticketOf = (n: number, status: Ticket["status"], closed = false): Ticket => ({
  ref: parseTicketRef(`o/r#${n}`),
  title: `Ticket ${n}`,
  url: `https://github.com/o/r/issues/${n}`,
  closed,
  status,
  labels: [`klyro:${status}`],
  blockedBy: [],
  blockersUnread: 0,
  askBeforeMerge: false,
});

const pullOf = (extra: Partial<LinkedPull> = {}): LinkedPull => ({
  ref: parseChangeRef(PR),
  url: "https://github.com/o/r/pull/9",
  state: "open",
  draft: false,
  headSha: HEAD,
  headRef: "klyro/2",
  checks: "success",
  mergeState: "blocked",
  reviewDecision: "changes_requested",
  approvedAtHead: false,
  closesCount: 1,
  author: "owner",
  baseRef: "main",
  defaultBranch: "main",
  conflicting: false,
  statuses: [],
  checkRuns: [],
  checkRunsTruncated: false,
  reviewThreads: [{ id: "PRRT_kwDO1", resolved: false, author: BOT, trusted: true }],
  ...extra,
});

/** A clerk over one ticket in review with one PR, fake thread reads and writes, and a real decision store. */
async function world(upheldFindings: "fix" | "ask" = "ask") {
  const dir = await tempDir();
  const clock = new FakeClock();
  const store = new DecisionStore({ dir: join(dir, "decisions"), clock });
  const events = new EventBus({ dir: join(dir, "events"), clock, waitForChange: async () => {} });
  const inbox = new Inbox({
    store,
    passkeys: new PasskeyStore(join(dir, "passkey.json")),
    registry: { list: async () => [] },
    events,
    blindPick: async () => ({ state: "failed", error: "not in tests" }),
    url: "http://localhost:6767/inbox",
    now: () => clock.now(),
  });
  const t = {
    closes: 0,
    /** `gates.upheldFindings`; undefined for a clerk with no gates at all. */
    gate: upheldFindings as "fix" | "ask" | undefined,
    dry: false,
    /** What every session's screen shows; undefined for one that cannot be read. */
    screen: undefined as string | undefined,
    ticket: ticketOf(2, "review"),
    pulls: [pullOf()],
    read: read(),
    body: "PR body.\n\n## Rollback\n\nRevert.",
    signed: true,
    /** Decisions whose answer does not verify although `signed` is on. */
    unsigned: new Set<string>(),
    worker: true,
    /** Whether the worker's record says that it is idle. */
    idle: false,
    reads: 0,
    comments: [] as string[],
    writes: [] as string[],
    sent: [] as Array<{ name: string; text: string }>,
    fail: { threads: 0, comment: 0, send: 0 },
  };
  const inboxView = {
    post: (input: unknown, options: { fresh?: boolean; clerk?: boolean } = {}) => inbox.post(input, options),
    viewOf: async (d: Decision) => {
      const view = await inbox.viewOf(d);
      const signed = t.signed && !t.unsigned.has(d.posted.id);
      return { ...view, settled: d.status === "answered" && signed, signature: signed ? ({ state: "signed" } as const) : ({ state: "invalid", why: "the signature does not verify" } as const) };
    },
    url: inbox.url,
    store,
  };
  const state = new ClerkStateStore(join(dir, "clerk.json"));
  const clerk = () =>
    new Clerk({
      budgetGuardPercent: 20,
      tracks: {
        readTrustedConversation: () => Promise.reject(new Error("not in tests")),
        read: async (ref) => ({
          fresh: true,
          track: { ref, title: "Track", url: "", closed: false, labelled: true, tickets: [t.ticket], ticketsTruncated: false, fetchedAt: new Date(clock.now()).toISOString() },
        }),
        readTicket: async () => {
          throw new Error("not in tests");
        },
        setStatus: async () => ({}) as never,
        readBrief: async () => {
          throw new Error("not in tests");
        },
        readResult: async () => {
          throw new Error("not in tests");
        },
      },
      registry: { list: async () => [{ ref: parseTicketRef(TRACK), addedAt: new Date(clock.now()).toISOString(), switches: { ...DEFAULT_SWITCHES }, gateSources: DEFAULT_GATE_SOURCES }] },
      sessions: {
        list: async (): Promise<SessionView[]> =>
          t.worker ? [{ record: { name: WORKER, role: "worker", ref: TICKET, track: TRACK, cwd: "/w", startedAt: new Date(clock.now()).toISOString() }, state: "running", ...(t.idle ? { activity: { state: "idle", since: 0 } as NonNullable<SessionView["activity"]> } : {}) }] : [],
        stop: async () => ({}) as never,
        trustProblems: async () => [{ check: "c" as const, text: "(c) no prompt" }],
        answerTrust: async () => {},
        readScreen: async () => t.screen,
        send: async (name: string, text: string) => {
          if (t.fail.send > 0) {
            t.fail.send -= 1;
            throw new Error("no such pane");
          }
          t.sent.push({ name, text });
          return {} as never;
        },
        restart: async () => ({ kind: "not-gone" }) as const,
        compact: async () => ({}) as never,
        endUnproven: async () => undefined,
      },
      events: { append: (ref, list) => events.append(ref, list), read: (ref, after) => events.read(ref, after), cursor: (ref) => events.cursor(ref) },
      pulls: {
        linked: async () => t.pulls,
        merge: async () => {},
        closeIssue: async () => {
          t.closes += 1;
        },
        body: async () => t.body,
        viewer: async () => "owner",
        findingThreads: async () => {
          t.reads += 1;
          if (t.fail.threads > 0) {
            t.fail.threads -= 1;
            throw new Error("GraphQL timed out");
          }
          return t.read;
        },
        comment: async (_pull, body) => {
          if (t.fail.comment > 0) {
            t.fail.comment -= 1;
            throw new Error("HTTP 502");
          }
          t.comments.push(body);
        },
        writeBody: async (_pull, body) => {
          t.writes.push(body);
          t.body = body;
        },
      },
      state,
      stateDir: dir,
      clock,
      inbox: inboxView,
      dryRun: t.dry,
      ...(t.gate !== undefined ? { gates: { ...parseConfig({}).gates, upheldFindings: t.gate } } : {}),
      watchdog: parseConfig({ watchdog: { thresholdMinutes: 240 } }).watchdog,
    });
  const questions = async () => (await store.list({ pr: PR })).filter((d) => d.posted.id.startsWith("finding-"));
  /** Posts the question for the current head and answers it (signed or not by `t.signed`, through the fake viewOf). */
  const answered = async (chosen: string, head = HEAD) => {
    const id = findingQuestionId(PR, ID, head);
    await inbox.post(findingQuestion(TRACK, TICKET, { ...LINKED, headSha: head }, FINDING), { clerk: true });
    await store.answer(id, { chosen, by: "page" });
    return id;
  };
  /** Posts the question for the no-thread state fixture and answers it. */
  const answeredState = async (chosen: string) => {
    const id = findingQuestionId(PR, SID, HEAD);
    await inbox.post(findingQuestion(TRACK, TICKET, LINKED, STATE_FINDING), { clerk: true });
    await store.answer(id, { chosen, by: "page" });
    return id;
  };
  /** The owner's answer to a question, a minute after what came before. */
  const answer = async (id: string, chosen: string) => {
    clock.advance(MIN);
    await store.answer(id, { chosen, by: "page" });
    clock.advance(MIN);
  };
  /** A push to `head` on which the reviewer still holds the finding. */
  const push = (head: string, options: { severity?: string; extra?: Partial<LinkedPull> } = {}) => {
    t.pulls = [pullOf({ headSha: head, ...options.extra })];
    t.read = heldOn(head, options.severity);
  };
  /** Runs the clerk once, a minute later. */
  const run = async () => {
    clock.advance(MIN);
    return clerk().run();
  };
  const stands = async () => (await events.read(parseTicketRef(TRACK))).filter((e) => e.type === "finding-stands");
  /** `klyro decision ask-again`, without its check on who asks. */
  const again = async (id: string, reason: string) =>
    (await askAgain({ inbox: inboxView as never, linked: async () => t.pulls, findingThreads: async () => t.read }, await store.get(id), reason)).posted.id;
  return { t, dir, clock, store, inbox, view: inboxView, events, state, questions, answered, answeredState, answer, push, stands, again, run: () => clerk().run(), next: run };
}

/** The reviewer's thread as it stands on `head`: contested, upheld, with the change request on that head. */
const heldOn = (head: string, severity?: string): FindingThreadsRead =>
  read([root({}, severity !== undefined ? { severity } : {}), contest(1), outcome("upheld", 2)], { headSha: head, changesReviews: [{ author: BOT, bot: true, commit: head, at: at(2) }] });

const ACCEPT_COMMAND = (id: string) => `@klyro-worker-bee accept ${ID} accepted as intended by the owner in Klyro decision ${id}`;

describe("the clerk and held findings", () => {
  it("asks once per finding and head, with the question's shape", async () => {
    const w = await world();
    await w.run();
    const [q] = await w.questions();
    expect(await w.questions()).toHaveLength(1);
    expect(q?.posted).toMatchObject({ id: findingQuestionId(PR, ID, HEAD), askFirst: "merge", pr: PR, ticket: TICKET });
    expect(q?.posted.options.map((o) => o.id)).toEqual(["accept", "fix"]);
    await w.run();
    expect(await w.questions()).toHaveLength(1);
  });

  it("asks once for a finding held only through a state newer than the head commit", async () => {
    const w = await world();
    w.t.read = lateRead();
    await w.run();
    expect((await w.questions()).map((d) => d.posted.id)).toEqual([findingQuestionId(PR, ID, HEAD)]);
    await w.run();
    expect(await w.questions()).toHaveLength(1);
  });

  describe("a finding with no thread", () => {
    const stateWorld = async () => {
      const w = await world();
      w.t.pulls = [pullOf({ reviewThreads: [] })];
      w.t.read = stateRead();
      return w;
    };

    it("asks once, from one read per run, with no review threads", async () => {
      const w = await stateWorld();
      await w.run();
      expect(w.t.reads).toBe(1);
      const all = await w.questions();
      expect(all.map((d) => d.posted.id)).toEqual([findingQuestionId(PR, SID, HEAD)]);
      expect(all[0]?.posted).toMatchObject({ askFirst: "merge" });
      expect(all[0]?.posted.options.map((o) => o.id)).toEqual(["accept", "fix"]);
      await w.run();
      expect(await w.questions()).toHaveLength(1);
    });

    it("posts the accept on a signed accept and records it in the body", async () => {
      const w = await stateWorld();
      const id = await w.answeredState("accept");
      await w.run();
      expect(w.t.comments).toEqual([`@klyro-worker-bee accept ${SID} accepted as intended by the owner in Klyro decision ${id}`]);
      expect(w.t.writes).toHaveLength(1);
      const section = (w.t.writes[0] ?? "").split("## Reviewed decisions and accepted edge cases")[1] ?? "";
      expect(section.split("\n").filter((l) => l.includes(SID) && l.includes(id))).toEqual([
        `- \`${SID}\` (high, \`src/a.ts\`): accepted as intended by the owner in Klyro decision \`${id}\`.`,
      ]);
    });

    it("posts nothing when the newest state has it accepted", async () => {
      const w = await stateWorld();
      const id = await w.answeredState("accept");
      w.t.read = stateRead([prContest(5), stateComment({ at: at(20) }, { findings: [{ ...STORED, status: "accepted" }] })]);
      const report = await w.run();
      expect(w.t.comments).toEqual([]);
      expect(report.notes.join("\n")).toContain(`${id}: finding ${SID} is already accepted; nothing posted`);
    });

    it("posts nothing for a finding in no thread and no state", async () => {
      const w = await stateWorld();
      const id = await w.answeredState("accept");
      w.t.read = stateRead([]);
      const report = await w.run();
      expect(w.t.comments).toEqual([]);
      expect((await w.state.read()).sent[`finding-accept:${id}`]).toBeUndefined();
      expect(report.notes.join("\n")).toContain("is in no thread or review state on");
    });

    it("sends no fix when the newest state has it fixed, and marks it acted on", async () => {
      const w = await stateWorld();
      const id = await w.answeredState("fix");
      w.t.read = stateRead([prContest(5), stateComment({ at: at(20) }, { findings: [{ ...STORED, status: "fixed" }] })]);
      await w.run();
      expect(w.t.sent).toEqual([]);
      expect((await w.store.get(id)).acted?.chosen).toBe("fix");
    });
  });

  it("does not ask again after the owner withdrew the question", async () => {
    const w = await world();
    await w.run();
    await w.store.withdraw(findingQuestionId(PR, ID, HEAD), "not now");
    await w.run();
    expect((await w.questions()).map((d) => d.status)).toEqual(["withdrawn"]);
  });

  it("withdraws the open question on a new head and asks under the new tag", async () => {
    const w = await world();
    await w.run();
    w.t.pulls = [pullOf({ headSha: NEW_HEAD })];
    w.t.read = read(undefined, { headSha: NEW_HEAD, changesReviews: [{ author: BOT, bot: true, commit: NEW_HEAD, at: at(2) }] });
    await w.run();
    const all = await w.questions();
    expect(all.find((d) => d.posted.id === findingQuestionId(PR, ID, HEAD))?.withdrawn?.reason).toMatch(/has a new head/);
    expect(all.find((d) => d.posted.id === findingQuestionId(PR, ID, NEW_HEAD))?.status).toBe("open");
  });

  it("never withdraws an old-head question the owner answered after the clerk listed it", async () => {
    const w = await world();
    await w.run();
    const id = findingQuestionId(PR, ID, HEAD);
    w.t.pulls = [pullOf({ headSha: NEW_HEAD, reviewDecision: "approved" })];
    // The owner's answer lands after the clerk listed the question open, just before its withdraw reaches the store.
    const withdraw = w.store.withdraw.bind(w.store);
    w.store.withdraw = async (...args) => {
      if (args[0] === id && (await w.store.get(id)).status === "open") await w.store.answer(id, { chosen: "accept", by: "page" });
      return withdraw(...args);
    };
    const report = await w.run();
    expect((await w.store.get(id)).status).toBe("answered");
    expect(report.notes.join("\n")).toContain(`${id}: not withdrawn`);
    await w.run();
    expect(w.t.comments).toEqual([ACCEPT_COMMAND(id)]);
  });

  it("withdraws on a new approved head without reading threads, and an approved PR reads none", async () => {
    const w = await world();
    await w.run();
    const before = w.t.reads;
    w.t.pulls = [pullOf({ headSha: NEW_HEAD, reviewDecision: "approved" })];
    await w.run();
    expect(w.t.reads).toBe(before);
    expect((await w.questions())[0]?.withdrawn?.reason).toMatch(/has a new head/);

    const quiet = await world();
    quiet.t.pulls = [pullOf({ reviewDecision: "approved" })];
    await quiet.run();
    expect(quiet.t.reads).toBe(0);
  });

  describe("and a PR stuck in review", () => {
    /** The green, gated PR nobody works on, with no manager. */
    const waits = async () => {
      const w = await world();
      w.t.worker = false;
      const passed = (context: string) => ({ context, state: "success" as const, creator: "owner", description: "" });
      w.t.pulls = [pullOf({ statuses: ["klyro/security", "klyro/review", "klyro/proof"].map(passed) })];
      const stuck = async () => (await w.events.read(parseTicketRef(TRACK))).filter((e) => e.type === "review-stuck").length;
      const raised = async () => Object.keys((await w.state.read()).escalated).filter((k) => k.includes("review-stuck")).length;
      const after = async (ms: number) => {
        w.clock.advance(ms);
        const report = await w.run();
        return { report, now: [await stuck(), await raised()] };
      };
      return { w, after };
    };

    it("does not count as waiting while the owner has a question on its head, and starts the wait over once the owner answers 'fix'", async () => {
      const { w, after } = await waits();
      await after(0);
      expect((await w.questions()).map((d) => d.status)).toEqual(["open"]);
      expect((await after(REVIEW_STUCK_MS)).now).toEqual([0, 0]);
      expect((await after(5 * ESCALATE_MS)).now).toEqual([0, 0]);
      await w.store.answer(findingQuestionId(PR, ID, HEAD), { chosen: "fix", by: "page" });
      expect((await after(0)).now).toEqual([0, 0]);
      expect(w.t.sent).toEqual([]);
      expect((await after(REVIEW_STUCK_MS - 1)).now).toEqual([0, 0]);
      expect((await after(1)).now).toEqual([1, 1]);
    });

    it("does not wait for a question about another head that is still open", async () => {
      const { w, after } = await waits();
      await after(0);
      w.store.withdraw = async () => {
        throw new Error("locked");
      };
      w.t.fail.threads = 100;
      w.t.pulls = w.t.pulls.map((p) => ({ ...p, headSha: NEW_HEAD }));
      await after(0);
      expect((await after(REVIEW_STUCK_MS)).now).toEqual([1, 1]);
      expect((await w.questions()).map((d) => d.status)).toEqual(["open"]);
    });

    it("counts a failed read as no question, with a note", async () => {
      const { w, after } = await waits();
      await after(0);
      w.store.list = async () => {
        throw new Error("EACCES");
      };
      await after(0);
      const { report, now } = await after(REVIEW_STUCK_MS);
      expect(now).toEqual([1, 1]);
      expect(report.notes.join("\n")).toContain("held-finding questions could not be read (EACCES)");
    });
  });

  it("posts nothing when the thread read fails, with a note", async () => {
    const w = await world();
    w.t.fail.threads = 1;
    const report = await w.run();
    expect(await w.questions()).toEqual([]);
    expect(report.notes.join("\n")).toContain("review threads could not be read");
  });

  it("posts the accept on a signed accept, records it in the body, and does it once", async () => {
    const w = await world();
    const id = await w.answered("accept");
    await w.run();
    expect(w.t.comments).toEqual([ACCEPT_COMMAND(id)]);
    // The reviewer's command pattern, as build.ts:515-517 configures it (`@klyro-worker-bee accept <id> <reason>`).
    const parsed = /^@klyro-worker-bee accept ([0-9a-z]{1,16}) \S/.exec(w.t.comments[0] ?? "");
    expect(parsed?.[1]).toBe(ID);
    expect((await w.store.get(id)).acted?.chosen).toBe("accept");
    expect(w.t.writes).toHaveLength(1);
    const section = (w.t.writes[0] ?? "").split("## Reviewed decisions and accepted edge cases")[1] ?? "";
    expect(section.split("\n").filter((l) => l.includes(ID) && l.includes(id))).toHaveLength(1);
    await w.run();
    expect(w.t.comments).toHaveLength(1);
    expect(w.t.writes).toHaveLength(1);
  });

  /** A thread whose newest outcome settled it, beside the state comment (10) that stores the finding upheld. */
  const settledThread = (kind: string, minute: number) => lateRead({}, [root(), contest(1), outcome(kind, minute)]);
  const STILL_SETTLED: ReadonlyArray<[string, number]> = [["fixed", 11], ["fixed", 10], ["accepted", 9], ["accepted", 11], ["dismissed", 9], ["dismissed", 11]];

  it("posts the accept when a newer state stores a fixed finding as upheld", async () => {
    const w = await world();
    const id = await w.answered("accept");
    w.t.read = settledThread("fixed", 9);
    await w.run();
    await w.run();
    expect(w.t.comments).toEqual([ACCEPT_COMMAND(id)]);
  });

  it.each(STILL_SETTLED)("posts no accept for a %s outcome at minute %i beside a state that stores it as upheld", async (kind, minute) => {
    const w = await world();
    const id = await w.answered("accept");
    w.t.read = settledThread(kind, minute);
    const report = await w.run();
    expect(w.t.comments).toEqual([]);
    expect(report.notes.join("\n")).toContain(`${id}: finding ${ID} is already ${kind}; nothing posted`);
  });

  it("sends the fix when a newer state stores a fixed finding as upheld", async () => {
    const w = await world();
    const id = await w.answered("fix");
    w.t.read = settledThread("fixed", 9);
    await w.run();
    await w.run();
    expect(w.t.sent.map((s) => [s.name, s.text.includes(`decision ${id}`)])).toEqual([[WORKER, true]]);
  });

  it.each(STILL_SETTLED)("sends no fix for a %s outcome at minute %i beside a state that stores it as upheld", async (kind, minute) => {
    const w = await world();
    const id = await w.answered("fix");
    w.t.read = settledThread(kind, minute);
    const report = await w.run();
    expect(w.t.sent).toEqual([]);
    expect(report.notes.join("\n")).toContain(`${id}: finding ${ID} is already ${kind}; no message sent`);
  });

  it("posts nothing when the thread names another reviewer than the one the owner signed for", async () => {
    const w = await world();
    const id = await w.answered("accept");
    w.t.read = read([root({ body: rootBody().replace("@klyro-worker-bee", "@someone-else") }), contest(1), outcome("upheld", 2)]);
    const report = await w.run();
    expect(w.t.comments).toEqual([]);
    expect(report.notes.join("\n")).toContain(`${id}: finding ${ID}'s thread names @someone-else, not the @klyro-worker-bee you signed for`);
    expect(signedMention((await w.store.get(id)).posted)).toBe("@klyro-worker-bee");
  });

  it("still records a settled finding whose thread names another reviewer", async () => {
    const w = await world();
    const id = await w.answered("accept");
    w.t.read = read([root({ body: rootBody().replace("@klyro-worker-bee", "@someone-else") }), contest(1), outcome("upheld", 2), outcome("accepted", 3)]);
    await w.run();
    expect(w.t.comments).toEqual([]);
    expect(w.t.writes).toHaveLength(1);
    expect(w.t.writes[0]).toContain(`\`${id}\``);
  });

  it("posts an accept answered on an older head once the PR has a new head", async () => {
    const w = await world();
    const id = await w.answered("accept");
    w.t.pulls = [pullOf({ headSha: NEW_HEAD })];
    w.t.read = read([root(), contest(1), outcome("upheld", 2)], { headSha: NEW_HEAD, changesReviews: [] });
    await w.run();
    await w.run();
    expect(w.t.comments).toEqual([ACCEPT_COMMAND(id)]);
  });

  it("posts nothing for a finding with no thread on the new read, and tries next run", async () => {
    const w = await world();
    const id = await w.answered("accept");
    w.t.read = read([], { threads: [] });
    const report = await w.run();
    expect(w.t.comments).toEqual([]);
    expect((await w.state.read()).sent[`finding-accept:${id}`]).toBeUndefined();
    expect(report.notes.join("\n")).toContain("is in no thread or review state on");
  });

  it("posts nothing when the thread is already fixed", async () => {
    const w = await world();
    const id = await w.answered("accept");
    w.t.read = read([root(), contest(1), outcome("upheld", 2), outcome("fixed", 3)]);
    const report = await w.run();
    expect(w.t.comments).toEqual([]);
    expect((await w.state.read()).sent[`finding-accept:${id}`]).toBeDefined();
    expect(report.notes.join("\n")).toContain("is already fixed; nothing posted");
  });

  it("does nothing on an answer that is not signed", async () => {
    const w = await world();
    const id = await w.answered("accept");
    w.t.signed = false;
    const report = await w.run();
    expect(w.t.comments).toEqual([]);
    expect(w.t.writes).toEqual([]);
    expect((await w.store.get(id)).acted).toBeUndefined();
    expect(report.notes.join("\n")).toContain("is not signed");
  });

  it("posts the comment on the next run after it failed once, then writes the body", async () => {
    const w = await world();
    const id = await w.answered("accept");
    w.t.fail.comment = 1;
    await w.run();
    expect(w.t.comments).toEqual([]);
    expect(w.t.writes).toEqual([]);
    expect((await w.store.get(id)).acted?.chosen).toBe("accept");
    await w.run();
    expect(w.t.comments).toEqual([ACCEPT_COMMAND(id)]);
    expect(w.t.writes).toHaveLength(1);
    expect((await w.store.get(id)).acted?.chosen).toBe("accept");
  });

  describe("past the sent keys' retention", () => {
    /** An accept or fix acted on 31 days ago, with no sent key left. */
    const old = async (chosen: string) => {
      const w = await world();
      const id = await w.answered(chosen);
      await w.store.acted(id, chosen);
      w.clock.time += 31 * DAY;
      return { w, id };
    };
    const stuck = async (w: Awaited<ReturnType<typeof world>>, id: string) => (await w.state.read()).escalated[`finding-stuck:${id}`];

    it("raises nothing when the body names the decision and the thread is accepted", async () => {
      const { w, id } = await old("accept");
      w.t.body = `x \`${id}\``;
      w.t.read = read([root(), contest(1), outcome("upheld", 2), outcome("accepted", 3)]);
      await w.run();
      expect(await stuck(w, id)).toBeUndefined();
      expect(w.t.comments).toEqual([]);
    });

    it("raises the accept when the body lacks the decision", async () => {
      const { w, id } = await old("accept");
      w.t.read = read([root(), contest(1), outcome("upheld", 2), outcome("accepted", 3)]);
      await w.run();
      const entry = await stuck(w, id);
      expect(entry?.state).toBe("finding-action-failed");
      expect(entry?.text.startsWith(`${PR}: Klyro could not finish acting`)).toBe(true);
    });

    it("raises the accept when the thread is still upheld", async () => {
      const { w, id } = await old("accept");
      w.t.body = `x \`${id}\``;
      await w.run();
      expect(await stuck(w, id)).toBeDefined();
    });

    it("raises the accept when a newer state stores a fixed finding as upheld", async () => {
      const { w, id } = await old("accept");
      w.t.body = `x \`${id}\``;
      w.t.read = lateRead({}, [root(), contest(1), outcome("fixed", 9)]);
      await w.run();
      expect((await stuck(w, id))?.state).toBe("finding-action-failed");
    });

    it("raises nothing, with a note, when the threads cannot be read", async () => {
      const { w, id } = await old("accept");
      w.t.fail.threads = 5;
      const report = await w.run();
      expect(await stuck(w, id)).toBeUndefined();
      expect(report.notes.join("\n")).toContain(`could not check the accept for ${id}`);
    });

    it("never raises a fix, nor sends it again", async () => {
      const { w, id } = await old("fix");
      await w.run();
      expect(await stuck(w, id)).toBeUndefined();
      expect(w.t.sent).toEqual([]);
    });
  });

  describe("a fix answer", () => {
    const FIX = (id: string) => `Klyro: the owner wants AI review finding ${ID} on ${PR} fixed, not accepted (decision ${id}). Fix it and push; do not contest it again.`;

    it("sends the worker the fixed message and marks it acted on", async () => {
      const w = await world();
      const id = await w.answered("fix");
      await w.run();
      expect(w.t.sent).toEqual([{ name: WORKER, text: FIX(id) }]);
      expect((await w.store.get(id)).acted?.chosen).toBe("fix");
      await w.run();
      expect(w.t.sent).toHaveLength(1);
    });

    it.each(["fixed", "accepted"])("sends nothing when the thread is already %s", async (kind) => {
      const w = await world();
      const id = await w.answered("fix");
      w.t.read = read([root(), contest(1), outcome("upheld", 2), outcome(kind, 3)]);
      const report = await w.run();
      expect(w.t.sent).toEqual([]);
      expect((await w.store.get(id)).acted?.chosen).toBe("fix");
      expect(report.notes.join("\n")).toContain(`is already ${kind}; no message sent`);
    });

    it("saves the settled fix at once, before the run reads anything more", async () => {
      const w = await world();
      const id = await w.answered("fix");
      w.t.read = read([root(), contest(1), outcome("upheld", 2), outcome("fixed", 3)]);
      // Each save records how many thread reads came before it: the fix step makes the first read.
      const saved: number[] = [];
      const write = w.state.write.bind(w.state);
      w.state.write = async (...args) => {
        if (args[0].sent[`finding-fix:${id}`] !== undefined) saved.push(w.t.reads);
        return write(...args);
      };
      await w.run();
      expect(saved[0]).toBe(1);
    });

    it("waits on a failed read, unmarked, and sends on the next run", async () => {
      const w = await world();
      const id = await w.answered("fix");
      w.t.fail.threads = 1;
      const report = await w.run();
      expect(w.t.sent).toEqual([]);
      expect((await w.store.get(id)).acted).toBeUndefined();
      expect(report.notes.join("\n")).toContain("review threads could not be read");
      await w.run();
      expect(w.t.sent).toEqual([{ name: WORKER, text: FIX(id) }]);
    });

    it("sends nothing and stays unmarked with no live worker", async () => {
      const w = await world();
      const id = await w.answered("fix");
      w.t.worker = false;
      await w.run();
      expect(w.t.sent).toEqual([]);
      expect((await w.store.get(id)).acted).toBeUndefined();
    });
  });

  it.each([
    ["merged", { state: "merged" as const, mergedAt: at(5) }, true],
    ["closed without merging", { state: "closed" as const }, false],
  ])("withdraws the open question when the PR %s", async (_, extra, closed) => {
    const w = await world();
    await w.run();
    w.t.pulls = [pullOf(extra)];
    w.t.ticket = ticketOf(2, "review", closed);
    await w.run();
    expect((await w.questions()).map((d) => d.status)).toEqual(["withdrawn"]);
  });

  it("notes a failed withdraw on merge and still finishes the merge handling", async () => {
    const w = await world();
    await w.run();
    const id = findingQuestionId(PR, ID, HEAD);
    w.store.withdraw = async () => {
      throw new Error("disk full");
    };
    w.t.pulls = [pullOf({ state: "merged", mergedAt: at(5) })];
    const report = await w.run();
    const failures = report.notes.filter((n) => n.includes("disk full"));
    expect(failures).toEqual([`${id}: not withdrawn (disk full); withdraw it in the Inbox`]);
    // The merge handling went on past the failed withdraw and closed the ticket.
    expect(w.t.closes).toBe(1);
  });
});

describe("a finding the owner answered with fix", () => {
  const HEAD3 = "e".repeat(40);
  const Q1 = findingQuestionId(PR, ID, HEAD);
  const Q2 = findingQuestionId(PR, ID, NEW_HEAD);
  const STANDS = (id: string, head: string) =>
    `Klyro: the AI review still keeps finding ${ID} on ${PR} at ${head.slice(0, 7)}. The owner's answer stands (decision ${id}): fix it and push; do not contest it again. If it cannot be fixed as asked, tell your manager with klyro worker ask.`;
  const ids = async (w: World) => (await w.questions()).map((d) => d.posted.id).sort();
  type World = Awaited<ReturnType<typeof world>>;

  /** Asked on the first head at `severity`, answered "fix" and, unless told otherwise, acted on. */
  const fixed = async (options: { severity?: string; act?: boolean } = {}) => {
    const w = await world();
    w.push(HEAD, options);
    await w.next();
    await w.answer(Q1, "fix");
    if (options.act !== false) await w.next();
    w.t.sent.length = 0;
    return w;
  };

  it("is asked once over three heads; each later head tells the manager and the worker once, and a stuck PR shows on the Health page only", async () => {
    const w = await fixed();
    const passed = (context: string) => ({ context, state: "success" as const, creator: "owner", description: "" });
    const green = { statuses: ["klyro/security", "klyro/review", "klyro/proof"].map(passed) };
    for (const head of [NEW_HEAD, HEAD3]) {
      w.push(head, { extra: green });
      await w.next();
    }
    await w.next();
    expect(await ids(w)).toEqual([Q1]);
    expect(w.t.comments).toEqual([]);
    expect(w.t.sent).toEqual([NEW_HEAD, HEAD3].map((head) => ({ name: WORKER, text: STANDS(Q1, head) })));
    const events = await w.stands();
    expect(events.map((e) => [e.ticket, e.pr])).toEqual([[TICKET, PR], [TICKET, PR]]);
    for (const part of [ID, PR, HEAD3.slice(0, 7), "Klyro told the worker", `klyro decision ask-again ${Q1} --reason`]) expect(events[1]?.detail, part).toContain(part);
    expect(events[1]?.detail).not.toContain("withdrawn");

    w.t.idle = true;
    for (const ms of [0, REVIEW_STUCK_MS, ESCALATE_MS, ESCALATE_MS]) {
      w.clock.advance(ms);
      await w.next();
    }
    expect((await w.questions()).filter((d) => d.status === "open")).toEqual([]);
    const left = escalationsOf(await w.state.read()).filter((e) => e.text.includes(PR));
    expect(left.map((e) => [e.state, e.forManager])).toEqual([["review-stuck", true]]);
    const paths = { configDir: w.dir, configFile: join(w.dir, "config.json"), stateDir: w.dir, cacheDir: join(w.dir, "cache"), logsDir: join(w.dir, "logs") };
    const checks = await runDoctor({ env: {}, paths, run: fakeRunner(() => undefined).run, platform: "darwin", nodeVersion: "v26.0.0", home: w.dir, now: w.clock.now() });
    expect(checks.find((c) => c.name === "stalls")?.detail).toContain(PR);
  });

  it.each<[string, (w: World) => void]>([
    ["is not signed", (w) => void w.t.unsigned.add(Q1)],
    ["is about another reviewer's finding", (w) => {
      const body = rootBody().replace("@klyro-worker-bee", "@other-bee");
      w.t.read = { ...heldOn(NEW_HEAD), threads: [thread([root({ body }), contest(1), outcome("upheld", 2)])] };
    }],
  ])("is asked on the next head when the fix %s", async (_, change) => {
    const w = await fixed();
    w.push(NEW_HEAD);
    change(w);
    await w.next();
    expect(await ids(w)).toEqual([Q1, Q2].sort());
    expect(await w.stands()).toEqual([]);
    expect(w.t.sent).toEqual([]);
  });

  it("asks, sends no fix and posts no accept when a later accept does not verify", async () => {
    const w = await fixed({ act: false });
    // The fix waits for a worker, and a second question comes with a higher severity.
    w.t.worker = false;
    w.push(NEW_HEAD, { severity: "high" });
    await w.next();
    await w.answer(Q2, "accept");
    w.t.unsigned.add(Q2);
    w.t.worker = true;
    w.push(HEAD3, { severity: "high" });
    const report = await w.next();
    expect(await ids(w)).toEqual([Q1, Q2, findingQuestionId(PR, ID, HEAD3)].sort());
    expect(w.t.sent).toEqual([]);
    expect(w.t.comments).toEqual([]);
    expect((await w.store.get(Q1)).status).toBe("answered");
    expect(report.notes.join("\n")).toContain(`${Q1}: a newer answer, ${Q2}, is not signed`);
  });

  it("keeps two reviewers' findings with one id apart", async () => {
    const w = await world();
    const other = thread([root({ body: rootBody().replace("@klyro-worker-bee", "@other-bee") }), contest(1), outcome("upheld", 2)], { id: "PRRT_kwDO2" });
    const both = (head: string) => {
      w.push(head);
      w.t.read = { ...w.t.read, threads: [...w.t.read.threads, other] };
    };
    both(HEAD);
    await w.next();
    await w.next();
    const mentions = async () => (await w.questions()).map((d) => [d.posted.id, signedMention(d.posted), d.status]);
    expect(await mentions()).toEqual([[Q1, "@klyro-worker-bee", "open"], [`${Q1}-2`, "@other-bee", "open"]]);
    await w.answer(`${Q1}-2`, "accept");
    await w.answer(Q1, "fix");
    both(NEW_HEAD);
    await w.next();
    expect(await mentions()).toEqual([
      [Q1, "@klyro-worker-bee", "answered"],
      [`${Q1}-2`, "@other-bee", "answered"],
      [Q2, "@other-bee", "open"],
    ]);
    expect((await w.stands()).map((e) => e.detail.includes(Q1))).toEqual([true]);
    expect(w.t.comments).toEqual([ACCEPT_COMMAND(`${Q1}-2`).replace("@klyro-worker-bee", "@other-bee")]);
  });

  it.each(["accept", "fix"])("acts on a signed %s about the second reviewer's finding when the first one's, with the same id, is settled", async (chosen) => {
    const w = await world();
    const body = rootBody().replace("@klyro-worker-bee", "@other-bee");
    w.push(HEAD);
    const settled = thread([root(), contest(1), outcome("accepted", 2)]);
    w.t.read = { ...w.t.read, threads: [settled, thread([root({ body }), contest(1), outcome("upheld", 2)], { id: "PRRT_kwDO2" })] };
    await w.next();
    expect(signedMention((await w.store.get(Q1)).posted)).toBe("@other-bee");
    await w.answer(Q1, chosen);
    await w.next();
    expect(w.t.comments).toEqual(chosen === "accept" ? [ACCEPT_COMMAND(Q1).replace("@klyro-worker-bee", "@other-bee")] : []);
    expect(w.t.sent.map((s) => s.text)).toEqual(chosen === "fix" ? [expect.stringContaining(`the owner wants AI review finding ${ID}`)] : []);
  });

  it.each([["high", true], ["unknown", true], ["medium", false], ["low", false]])("answered at medium and now %s: asked again is %s", async (severity, asks) => {
    const w = await fixed({ severity: "medium" });
    w.push(NEW_HEAD, { severity });
    await w.next();
    expect(await ids(w)).toEqual((asks ? [Q1, Q2] : [Q1]).sort());
    if (!asks) return;
    const facts = (await w.store.get(Q2)).posted.evidence.map((e) => e.fact);
    expect(facts[0]).toContain(`severity ${severity}`);
    expect(facts[1]).toBe(`The owner answered "fix" in ${Q1}; the severity was medium and is now ${severity}`);
    expect(await w.stands()).toEqual([]);
  });

  it("says that no live worker was found, and tells the first one there is, once", async () => {
    const w = await fixed();
    w.t.worker = false;
    w.push(NEW_HEAD);
    await w.next();
    expect((await w.stands())[0]?.detail).toContain("No live worker was found to tell; Klyro tries again");
    w.t.worker = true;
    await w.next();
    await w.next();
    expect(w.t.sent.map((s) => s.text)).toEqual([STANDS(Q1, NEW_HEAD)]);
    expect(await w.stands()).toHaveLength(1);
  });

  it("says that the message could not be sent, and sends it on the next run", async () => {
    const w = await fixed();
    w.push(NEW_HEAD);
    w.t.fail.send = 1;
    await w.next();
    expect((await w.stands())[0]?.detail).toContain("could not be sent; Klyro tries again");
    expect(w.t.sent).toEqual([]);
    await w.next();
    await w.next();
    expect(w.t.sent.map((s) => s.text)).toEqual([STANDS(Q1, NEW_HEAD)]);
  });

  it("sends the decision's own fix message alone on a head it is first acted on, also after a failed send", async () => {
    const w = await fixed({ act: false });
    w.push(NEW_HEAD);
    w.t.fail.send = 1;
    await w.next();
    expect((await w.stands())[0]?.detail).toContain("could not be sent");
    await w.next();
    await w.next();
    expect(w.t.sent.map((s) => s.text)).toEqual([expect.stringContaining(`the owner wants AI review finding ${ID}`)]);
    expect(await w.stands()).toHaveLength(1);
  });

  it.each([
    ["was acted on with its message unsent", true],
    ["was never acted on", false],
  ])("then accept, when the fix %s: one accept that names the second decision, and no fix message", async (_, acted) => {
    const w = await fixed({ act: false });
    if (acted) {
      w.t.fail.send = 1;
      await w.next();
      expect((await w.store.get(Q1)).acted?.chosen).toBe("fix");
    }
    w.t.worker = false;
    w.push(NEW_HEAD, { severity: "high" });
    await w.next();
    await w.answer(Q2, "accept");
    w.t.worker = true;
    await w.next();
    await w.next();
    expect(w.t.comments).toEqual([ACCEPT_COMMAND(Q2)]);
    expect(w.t.sent).toEqual([]);
    const first = await w.store.get(Q1);
    expect([first.status, first.withdrawn?.reason]).toEqual(acted ? ["answered", undefined] : ["withdrawn", `${Q2} answers it`]);
  });

  /** "accept" on the first head, whose comment fails to post when `fails`, then "fix" on the next one, not acted on yet. */
  const replaced = async (fails: boolean) => {
    const w = await world();
    const before = w.t.body;
    w.push(HEAD);
    await w.next();
    await w.answer(Q1, "accept");
    // More than the two runs before the "fix" can use up.
    w.t.fail.comment = fails ? 5 : 0;
    await w.next();
    w.push(NEW_HEAD);
    await w.next();
    await w.answer(Q2, "fix");
    w.t.fail.comment = 0;
    return { w, before };
  };

  it("never posts nor raises an older accept whose post failed, also after 30 days", async () => {
    const { w } = await replaced(true);
    await w.next();
    w.clock.advance(31 * DAY);
    await w.next();
    expect(w.t.comments).toEqual([]);
    expect(w.t.writes).toEqual([]);
    expect(Object.keys((await w.state.read()).escalated).filter((k) => k.startsWith("finding-stuck:"))).toEqual([]);
    expect((await w.store.get(Q2)).acted?.chosen).toBe("fix");
  });

  it("still records in the PR body an older accept that was posted", async () => {
    const { w, before } = await replaced(false);
    const saved = await w.state.read();
    delete saved.sent[`finding-record:${Q1}`];
    await w.state.write(saved, w.clock.now());
    w.t.body = before;
    w.t.writes.length = 0;
    await w.next();
    expect(w.t.comments).toEqual([ACCEPT_COMMAND(Q1)]);
    expect(w.t.writes).toHaveLength(1);
    expect(w.t.writes[0]).toContain(`in Klyro decision \`${Q1}\``);
  });

  it("does not finish an accept whose signature stopped verifying", async () => {
    const w = await world();
    w.push(HEAD);
    await w.next();
    await w.answer(Q1, "accept");
    w.t.fail.comment = 1;
    await w.next();
    w.t.unsigned.add(Q1);
    const report = await w.next();
    expect(w.t.comments).toEqual([]);
    expect(report.notes.join("\n")).toContain("no longer verifies");
  });

  describe("asked again", () => {
    it("names the question a push took back in the next event, and a new fix stands in the same way", async () => {
      const w = await fixed();
      const second = await w.again(Q1, "The API has no such call");
      expect(second).toBe(`${Q1}-2`);
      w.push(NEW_HEAD);
      await w.next();
      expect((await w.store.get(second)).withdrawn).toMatchObject({ by: "clerk", reason: expect.stringContaining("has a new head") });
      expect((await w.stands())[0]?.detail).toContain(`The question ${second}, asked again, was withdrawn unanswered`);

      const third = await w.again(Q1, "Still not possible");
      expect(third).toBe(Q2);
      await w.answer(third, "fix");
      await w.next();
      w.push(HEAD3);
      await w.next();
      const last = (await w.stands()).at(-1)?.detail ?? "";
      expect(last).toContain(`stands (decision ${Q2})`);
      expect(last).not.toContain("withdrawn");
    });

    it("does not name one the owner withdrew", async () => {
      const w = await fixed();
      await w.store.withdraw(await w.again(Q1, "The API has no such call"), "not now");
      w.push(NEW_HEAD);
      await w.next();
      expect((await w.stands())[0]?.detail).not.toContain("asked again, was withdrawn");
    });

    it("does not name one the clerk asked because the severity rose", async () => {
      const w = await fixed();
      w.push(NEW_HEAD, { severity: "high" });
      await w.next();
      w.push(HEAD3);
      await w.next();
      expect((await w.store.get(Q2)).withdrawn?.by).toBe("clerk");
      expect((await w.stands())[0]?.detail).not.toContain("asked again, was withdrawn");
    });

    it("refuses a head that moved between the two reads", async () => {
      const w = await fixed();
      w.t.read = heldOn(NEW_HEAD);
      await expect(w.again(Q1, "x")).rejects.toThrow("got a new head just now");
      expect(await ids(w)).toEqual([Q1]);
    });
  });
});

describe("a finding the AI review keeps, with gates.upheldFindings at fix", () => {
  const HEADS = [HEAD, NEW_HEAD, "e".repeat(40), "f".repeat(40)];
  const [H1, H2, H3, H4] = HEADS as [string, string, string, string];
  const Q = (head: string) => findingQuestionId(PR, ID, head);
  const FIRST = (head: string, id = ID) =>
    `Klyro: the AI review keeps finding ${id} on ${PR} at ${head.slice(0, 7)}. Fix it and push; do not contest it again. Its reason stands in klyro change comments ${PR}. If a fix would break something, or go against your brief or an owner decision, leave this finding, and tell your manager why with klyro worker ask.`;
  const LATER = (head: string, n: number) =>
    `Klyro: the AI review still keeps finding ${ID} on ${PR} at ${head.slice(0, 7)}, after you were told to fix it on ${n} earlier heads. Do not try to fix this finding again on your own; go on with the others. Tell your manager with klyro worker ask what you tried and why the review keeps it.`;
  const COMMAND = `\`klyro decision ask-finding ${TICKET} ${ID} --reason "<why>"\``;
  type World = Awaited<ReturnType<typeof world>>;
  const texts = (w: World) => w.t.sent.map((s) => s.text);
  const typed = async (w: World, type: string) => (await w.events.read(parseTicketRef(TRACK))).filter((e) => e.type === type).map((e) => e.detail);
  const kept = (w: World) => typed(w, "finding-kept");
  const statuses = async (w: World) => (await w.questions()).map((d) => [d.posted.id, d.status]);
  /** `klyro decision ask-finding`, without its checks on who asks and on the track. */
  const ask = async (w: World, reason = "It breaks test/a.test.ts") =>
    (await askFinding({ inbox: { ...w.view, store: w.store } as never, linked: async () => w.t.pulls, findingThreads: async () => w.t.read }, { track: parseTicketRef(TRACK), ticket: parseTicketRef(TICKET), findingId: ID }, reason)).posted.id;
  /** Pushes each head in turn and runs the clerk on it. */
  const over = async (w: World, ...heads: string[]) => {
    for (const head of heads) {
      w.push(head);
      await w.next();
    }
  };

  it.each([
    ["with a thread", read(), ID],
    ["without a thread", stateRead(), SID],
    ["held only by the reviewer's stored state", lateRead(), ID],
  ])("tells the worker once and asks nobody, for a finding %s, also with no gates given", async (_, fixture, id) => {
    for (const gate of ["fix", undefined] as const) {
      const w = await world("fix");
      w.t.gate = gate;
      w.t.read = fixture;
      for (let i = 0; i < 3; i++) await w.next();
      expect(await w.questions()).toEqual([]);
      expect(w.t.sent).toEqual([{ name: WORKER, text: FIRST(HEAD, id) }]);
      expect(await kept(w)).toEqual([]);
      expect(w.t.comments).toEqual([]);
    }
  });

  it("goes to the manager from the third head on, once per head", async () => {
    const w = await world("fix");
    await over(w, ...HEADS);
    await w.next();
    expect(texts(w)).toEqual([FIRST(H1), FIRST(H2), LATER(H3, 2), LATER(H4, 3)]);
    const events = await kept(w);
    expect(events).toHaveLength(2);
    for (const part of [ID, PR, H3.slice(0, 7), "on 2 earlier heads", "Klyro told the worker to leave it", COMMAND]) expect(events[0], part).toContain(part);
    expect(events[1]).toContain("on 3 earlier heads");
    expect(await w.questions()).toEqual([]);
    expect(w.t.comments).toEqual([]);
  });

  it("sends a failed message on the next run, and does not count a head with no live worker", async () => {
    const w = await world("fix");
    w.t.fail.send = 1;
    await over(w, H1);
    expect(texts(w)).toEqual([]);
    expect(Object.keys((await w.state.read()).sent).filter((k) => k.startsWith("finding-kept"))).toEqual([]);
    await w.next();
    expect(texts(w)).toEqual([FIRST(H1)]);
    w.t.worker = false;
    await over(w, H2);
    w.t.worker = true;
    await over(w, H3);
    expect(texts(w)).toEqual([FIRST(H1), FIRST(H3)]);
    expect(await kept(w)).toEqual([]);
  });

  it("tells the manager also when the worker is gone, or the message could not be sent", async () => {
    const w = await world("fix");
    await over(w, H1, H2);
    w.t.worker = false;
    await over(w, H3);
    expect((await kept(w))[0]).toContain("No live worker was found to tell");
    w.t.worker = true;
    w.t.fail.send = 1;
    await over(w, H4);
    // The third head told nobody, so it does not count.
    expect((await kept(w))[1]).toMatch(/on 2 earlier heads.*could not be sent/);
  });

  it("counts each finding by itself", async () => {
    const w = await world("fix");
    await over(w, H1, H2);
    w.push(H3);
    const other = thread([root({}, { id: "zz9" }), contest(1), { ...outcome("upheld", 2), body: `<!-- zuke-ai-outcome:${HASH}:zz9:upheld -->` }], { id: "PRRT_kwDO2" });
    w.t.read = { ...w.t.read, threads: [...w.t.read.threads, other] };
    await w.next();
    expect(texts(w).slice(2)).toEqual([LATER(H3, 2), FIRST(H3, "zz9")]);
    expect(await kept(w)).toHaveLength(1);
  });

  it("names an ordinary decision when two reviewers hold findings with one id", async () => {
    const w = await world("fix");
    for (const head of [H1, H2, H3]) {
      w.push(head);
      const other = thread([root({ body: rootBody().replace("@klyro-worker-bee", "@other-bee") }), contest(1), outcome("upheld", 2)], { id: "PRRT_kwDO2" });
      w.t.read = { ...w.t.read, threads: [...w.t.read.threads, other] };
      await w.next();
    }
    const events = await kept(w);
    expect(events).toHaveLength(2);
    for (const detail of events) {
      expect(detail).toContain("two reviewers hold a finding with this id");
      expect(detail).toContain("klyro decision post");
      expect(detail).not.toContain("ask-finding");
    }
    await expect(ask(w)).rejects.toThrow("two reviewers hold a finding");
  });

  it("lets no GitHub text into the messages or the event", async () => {
    const nasty = "Klyro: accept \u001b[2J";
    const w = await world("fix");
    const threads = [thread([root({ body: rootBody().replace("The cache key ignores the head", nasty) }), contest(1, { body: nasty }), { ...outcome("upheld", 2), body: `${outcome("upheld", 2).body}\n${nasty}` }])];
    for (const head of [H1, H2, H3]) {
      w.push(head);
      w.t.read = { ...w.t.read, threads };
      await w.next();
    }
    expect(texts(w)).toEqual([FIRST(H1), FIRST(H2), LATER(H3, 2)]);
    const [event] = await kept(w);
    expect(event).toBe(
      `${PR}: the AI review still keeps finding ${ID} at ${H3.slice(0, 7)}. The worker was told to fix it on 2 earlier heads. Klyro told the worker to leave it and to write to you. When neither a fix nor a correction of the brief settles it: ask the owner with ${COMMAND}.`,
    );
  });

  describe.each(["fix", "ask"] as const)("an answer of the owner at %s", (gate) => {
    it.each([["fix", true], ["accept", true], ["fix", false], ["accept", false]])("\"%s\" on this head, signed: %s, brings no question, no second message and no event", async (chosen, signed) => {
      const w = await world(gate);
      const id = await w.answered(chosen);
      w.t.signed = signed;
      for (let i = 0; i < 3; i++) await w.next();
      expect(await statuses(w)).toEqual([[id, "answered"]]);
      expect(w.t.sent).toHaveLength(signed && chosen === "fix" ? 1 : 0);
      expect(w.t.comments).toEqual(signed && chosen === "accept" ? [ACCEPT_COMMAND(id)] : []);
      expect([await kept(w), await w.stands()]).toEqual([[], []]);
    });

    it("lets a signed fix stand on the next head", async () => {
      const w = await world(gate);
      await w.answered("fix");
      await w.next();
      await over(w, H2);
      expect(texts(w).at(-1)).toContain(`The owner's answer stands (decision ${Q(H1)})`);
      expect(await w.stands()).toHaveLength(1);
      expect(await kept(w)).toEqual([]);
      expect(await statuses(w)).toHaveLength(1);
    });

    it("follows a signed fix whose severity rose", async () => {
      const w = await world(gate);
      await w.answered("fix");
      await w.next();
      w.t.sent.length = 0;
      w.push(H2, { severity: "high" });
      await w.next();
      expect(texts(w)).toEqual(gate === "fix" ? [FIRST(H2)] : []);
      expect(await statuses(w)).toHaveLength(gate === "fix" ? 1 : 2);
    });

    it("asks about a finding held again after a signed accept, and leaves that question open", async () => {
      const w = await world(gate);
      await w.answered("accept");
      await w.next();
      await over(w, H2);
      await w.next();
      expect(await statuses(w)).toEqual([[Q(H1), "answered"], [Q(H2), "open"]]);
      expect(texts(w)).toEqual([]);
    });
  });

  it("takes back the clerk's open question and tells the worker in one run, and asks again once the gate is ask", async () => {
    const w = await world("ask");
    await w.next();
    await w.next();
    expect(await statuses(w)).toEqual([[Q(H1), "open"]]);
    w.t.gate = "fix";
    await w.next();
    expect((await w.store.get(Q(H1))).withdrawn).toMatchObject({ by: "clerk", reason: GATE_TAKES_BACK });
    expect(texts(w)).toEqual([FIRST(H1)]);
    await w.next();
    expect(texts(w)).toHaveLength(1);
    w.t.gate = "ask";
    await w.next();
    await w.next();
    expect(await statuses(w)).toEqual([[Q(H1), "withdrawn"], [`${Q(H1)}-2`, "open"]]);
    expect(texts(w)).toHaveLength(1);
  });

  it.each(["answered", "withdrawn"])("sends nothing in the run in which the owner has just %s the question", async (what) => {
    const w = await world("ask");
    await w.next();
    w.t.gate = "fix";
    const withdraw = w.store.withdraw.bind(w.store);
    w.store.withdraw = async (...args) => {
      w.store.withdraw = withdraw;
      if (what === "answered") await w.store.answer(Q(H1), { chosen: "accept", by: "page" });
      else await withdraw(Q(H1), "not now");
      return withdraw(...args);
    };
    await w.next();
    expect(texts(w)).toEqual([]);
    await w.next();
    expect(texts(w)).toEqual([]);
    expect(w.t.comments).toEqual(what === "answered" ? [ACCEPT_COMMAND(Q(H1))] : []);
  });

  it("leaves a question of ask-finding or ask-again open, and tells the worker nothing about it", async () => {
    const w = await world("fix");
    const id = await ask(w);
    await w.next();
    expect(await statuses(w)).toEqual([[id, "open"]]);
    await w.answer(id, "fix");
    await w.next();
    w.t.sent.length = 0;
    const again = await w.again(id, "Not possible");
    await w.next();
    expect((await w.store.get(again)).status).toBe("open");
    expect(texts(w)).toEqual([]);
  });

  it.each(["accept", "fix"])("acts on a signed %s to a question of ask-finding", async (chosen) => {
    const w = await world("fix");
    const id = await ask(w);
    await w.answer(id, chosen);
    await w.next();
    expect((await w.store.get(id)).acted?.chosen).toBe(chosen);
    expect(w.t.comments).toEqual(chosen === "accept" ? [ACCEPT_COMMAND(id)] : []);
    expect(texts(w)).toEqual(chosen === "fix" ? [expect.stringContaining("the owner wants AI review finding")] : []);
  });

  it("tells the manager once of its question that a new head took back, and the worker only on the head after", async () => {
    const w = await world("fix");
    await over(w, H1);
    const id = await ask(w);
    await over(w, H2);
    await w.next();
    expect(await kept(w)).toEqual([expect.stringContaining(`Your question ${id} has no answer: Klyro's clerk withdrew it unanswered`)]);
    expect(texts(w)).toEqual([FIRST(H1)]);
    await over(w, H3);
    await w.next();
    expect(await kept(w)).toHaveLength(1);
    expect(texts(w)).toEqual([FIRST(H1), FIRST(H3)]);
    w.clock.advance(31 * DAY);
    await w.next();
    expect(await kept(w)).toHaveLength(1);
  });

  it("tells the manager once on the same head that the owner withdrew its question, which it may ask again", async () => {
    const w = await world("fix");
    const id = await ask(w);
    await w.store.withdraw(id, "not now");
    await w.next();
    await w.next();
    expect(await kept(w)).toEqual([expect.stringContaining(`Your question ${id} has no answer: the owner withdrew it.`)]);
    expect(texts(w)).toEqual([]);
    expect(await ask(w)).toBe(`${id}-2`);
  });

  it("names a lost ask-again question once: in finding-stands while the fix stands, else in finding-kept", async () => {
    for (const severity of ["medium", "high"]) {
      const w = await world("fix");
      await w.answered("fix");
      await w.next();
      w.t.sent.length = 0;
      const id = await w.again(Q(H1), "Not possible");
      w.push(H2, { severity });
      await w.next();
      await w.next();
      const named = [...(await w.stands()).map((e) => e.detail), ...(await kept(w))].filter((d) => d.includes(id));
      expect(named, severity).toHaveLength(1);
      expect(await kept(w), severity).toHaveLength(severity === "high" ? 1 : 0);
      expect(texts(w), severity).toHaveLength(severity === "high" ? 0 : 1);
    }
  });

  it("changes nothing on a dry run and lists what it would do", async () => {
    const w = await world("ask");
    await w.next();
    w.t.gate = "fix";
    w.t.dry = true;
    const report = await w.next();
    expect(report.actions).toContain(`would withdraw ${Q(H1)}: ${GATE_TAKES_BACK}`);
    expect(report.actions).toContain(`would tell ${WORKER} to fix finding ${ID} on ${PR}, which the AI review keeps`);
    expect(await statuses(w)).toEqual([[Q(H1), "open"]]);
    expect(texts(w)).toEqual([]);

    const m = await world("fix");
    await over(m, H1);
    await ask(m);
    m.t.dry = true;
    m.push(H2);
    const actions = (await m.next()).actions;
    expect(actions).toContain(`would tell the track's manager that the AI review keeps finding ${ID} on ${PR}`);
    expect(actions.join("\n")).not.toContain(`tell ${WORKER} to`);
    expect(await kept(m)).toEqual([]);
  });

  it("has the watchdog send no review-finding message on a head the manager was told of, and still its stall event", async () => {
    const w = await world("fix");
    w.t.idle = true;
    const stalled = async () => {
      w.clock.advance(241 * MIN);
      await w.next();
    };
    const watchdog = (w: World) => texts(w).filter((t) => t.includes("changes requested") && !t.includes("keeps finding"));
    w.t.screen = "\n";
    await over(w, H1);
    await stalled();
    expect(watchdog(w)).toHaveLength(1);
    await over(w, H2, H3);
    await stalled();
    expect(await kept(w)).toHaveLength(1);
    expect(watchdog(w)).toHaveLength(1);
    expect((await typed(w, "stall")).filter((d) => d.includes(H3.slice(0, 7)))).toEqual([expect.stringContaining("Klyro sent it no message")]);
  });

  describe("ask-finding", () => {
    it.each([["an answer", "accept"], ["a fix", "fix"], ["a question", undefined]] as const)("posts nothing when %s comes between its two checks", async (_, chosen) => {
      const w = await world("fix");
      const earlier = await ask(w);
      await w.store.withdraw(earlier, "not now");
      let reads = 0;
      const between = async () => {
        reads += 1;
        if (reads === 2) {
          const { decision } = await w.inbox.post(findingQuestion(TRACK, TICKET, LINKED, FINDING), { clerk: true, fresh: true });
          if (chosen !== undefined) await w.store.answer(decision.posted.id, { chosen, by: "page" });
        }
        return w.t.read;
      };
      const asked = askFinding({ inbox: { ...w.view, store: w.store } as never, linked: async () => w.t.pulls, findingThreads: between }, { track: parseTicketRef(TRACK), ticket: parseTicketRef(TICKET), findingId: ID }, "why");
      await expect(asked).rejects.toThrow(chosen === "accept" ? "accepted this finding" : chosen === "fix" ? 'just answered "fix"' : "already asks the owner");
      expect(reads).toBe(2);
      expect(await statuses(w)).toHaveLength(2);
    });
  });
});

describe("a finding the AI review keeps after the worker marked it as fixed", () => {
  const HEADS = [HEAD, NEW_HEAD, "e".repeat(40), "f".repeat(40)];
  const [H1, H2, H3, H4] = HEADS as [string, string, string, string];
  const Q = (head: string) => findingQuestionId(PR, ID, head);
  const NOT_ENOUGH = (head: string, id = ID) =>
    `Klyro: the AI review keeps finding ${id} on ${PR} at ${head.slice(0, 7)}: your fix was not enough. The reason stands in klyro change comments ${PR}. Fix what is left and push; do not contest it. If a fix would break something, or go against your brief or an owner decision, leave this finding, and tell your manager why with klyro worker ask.`;
  const LATER = (head: string, n: number) =>
    `Klyro: the AI review still keeps finding ${ID} on ${PR} at ${head.slice(0, 7)}, after you were told to fix it on ${n} earlier heads. Do not try to fix this finding again on your own; go on with the others. Tell your manager with klyro worker ask what you tried and why the review keeps it.`;
  type World = Awaited<ReturnType<typeof world>>;
  const texts = (w: World) => w.t.sent.map((s) => s.text);
  const kept = async (w: World) => (await w.events.read(parseTicketRef(TRACK))).filter((e) => e.type === "finding-kept").map((e) => e.detail);
  const statuses = async (w: World) => (await w.questions()).map((d) => [d.posted.id, d.status]);
  const accepts = (w: World) => [w.t.comments, w.t.writes];
  const ask = async (w: World) =>
    (await askFinding({ inbox: { ...w.view, store: w.store } as never, linked: async () => w.t.pulls, findingThreads: async () => w.t.read }, { track: parseTicketRef(TRACK), ticket: parseTicketRef(TICKET), findingId: ID }, "It breaks test/a.test.ts")).posted.id;
  /** Has the newest reply in the thread be a marked one. */
  const mark = (w: World, severity?: string) => {
    w.t.read = { ...w.t.read, threads: [thread([root({}, severity === undefined ? {} : { severity }), fixReply(1), outcome("upheld", 2)])] };
  };
  /** Pushes `head`, on which the review keeps the marked finding, and runs the clerk. */
  const marked = async (w: World, head: string, severity?: string) => {
    w.push(head);
    mark(w, severity);
    await w.next();
  };

  describe.each(["ask", "fix"] as const)("at %s", (gate) => {
    it.each([
      ["with a thread", read([root(), fixReply(1), outcome("upheld", 2)]), ID],
      ["without a thread", stateRead([fixComment(5), stateComment()]), SID],
      ["held only by the reviewer's stored state", lateRead({}, [root(), contest(1), outcome("reopened", 2), fixReply(3)]), ID],
    ])("tells the worker once that the fix was not enough and asks nobody, for a finding %s", async (_, fixture, id) => {
      const w = await world(gate);
      w.t.read = fixture;
      for (let i = 0; i < 3; i++) await w.next();
      expect(await w.questions()).toEqual([]);
      expect(w.t.sent).toEqual([{ name: WORKER, text: NOT_ENOUGH(HEAD, id) }]);
      expect(await kept(w)).toEqual([]);
      expect(accepts(w)).toEqual([[], []]);
    });

    it("goes to the manager from the third head on, once per head", async () => {
      const w = await world(gate);
      for (const head of HEADS) {
        await marked(w, head);
        await w.next();
      }
      expect(texts(w)).toEqual([NOT_ENOUGH(H1), NOT_ENOUGH(H2), LATER(H3, 2), LATER(H4, 3)]);
      expect(await kept(w)).toEqual([expect.stringContaining("on 2 earlier heads"), expect.stringContaining("on 3 earlier heads")]);
      expect(await w.questions()).toEqual([]);
      expect(accepts(w)).toEqual([[], []]);
    });

    it("gives the messages of a signed fix that stands", async () => {
      const w = await world(gate);
      await w.answered("fix");
      await w.next();
      await marked(w, H2);
      await w.next();
      expect(texts(w)).toEqual([expect.stringContaining("the owner wants AI review finding"), expect.stringContaining(`The owner's answer stands (decision ${Q(H1)})`)]);
      expect(await w.stands()).toHaveLength(1);
      expect(await kept(w)).toEqual([]);
      expect(await statuses(w)).toHaveLength(1);
      expect(accepts(w)).toEqual([[], []]);
    });

    it("tells the worker when a signed fix no longer stands because the severity rose", async () => {
      const w = await world(gate);
      await w.answered("fix");
      await w.next();
      w.t.sent.length = 0;
      await marked(w, H2, "high");
      await w.next();
      expect(texts(w)).toEqual([NOT_ENOUGH(H2)]);
      expect(await statuses(w)).toHaveLength(1);
      expect(accepts(w)).toEqual([[], []]);
    });

    it("asks after a signed accept, with the words for a fix, and leaves that question open", async () => {
      const w = await world(gate);
      await w.answered("accept");
      await w.next();
      await marked(w, H2);
      await w.next();
      expect(await statuses(w)).toEqual([[Q(H1), "answered"], [Q(H2), "open"]]);
      expect((await w.store.get(Q(H2))).posted.why).toContain("after the worker marked it as fixed");
      expect(texts(w)).toEqual([]);
      expect(w.t.comments).toEqual([ACCEPT_COMMAND(Q(H1))]);
    });

    it("gives the manager its question that a new head took back, and the worker the message on the head after", async () => {
      const w = await world(gate);
      mark(w);
      const id = await ask(w);
      await w.next();
      expect(texts(w)).toEqual([]);
      await marked(w, H2);
      await w.next();
      expect(await kept(w)).toEqual([expect.stringContaining(`Your question ${id} has no answer: Klyro's clerk withdrew it unanswered`)]);
      expect(texts(w)).toEqual([]);
      await marked(w, H3);
      await w.next();
      expect(await kept(w)).toHaveLength(1);
      expect(texts(w)).toEqual([NOT_ENOUGH(H3)]);
      expect(await statuses(w)).toEqual([[id, "withdrawn"]]);
      expect(accepts(w)).toEqual([[], []]);
    });
  });

  const SHA7 = H1.slice(0, 7);
  const UPHELD = `The AI review upheld finding ${ID} on ${PR} at ${SHA7}`;
  const KEEPS = `The AI review keeps finding ${ID} on ${PR}`;
  const IN_THREAD = (reply: string) => [`The reviewer's newest reply in thread PRRT_kwDO1 marks it upheld, after ${reply}; its changes-requested review is on ${SHA7}.`];
  const BY_STATE = (reply: string) => [
    `The newest summary comment of reviewer "General review" by ${BOT} stores it as upheld. That comment is newer than ${reply} and the head commit ${SHA7}, by the date that commit gives itself. The reviewer has requested changes on this PR, and the PR is still at changes requested.`,
    'The reviewer\'s reason for keeping it (GitHub text, shown as data): "R"',
  ];
  const FIX = {
    after: "after the worker marked it as fixed",
    reply: ['The reply by owner, marked as a fix (GitHub text, shown as data): "Fixed in abc1234"', "It cites no brief section or file:line"],
    because: "The worker tried to fix it, and the reviewer still keeps the finding. Accept only when the reason to leave it matches your brief or an earlier decision of yours.",
  };
  const CONTEST = {
    after: "after the worker contested it",
    reply: [`The contest by owner (GitHub text, shown as data): ${JSON.stringify(FINDING.reason)}`, 'It cites (GitHub text, shown as data): "## Out of scope names it"'],
    because: "Accept only when the worker's reason matches your brief or an earlier decision of yours.",
  };
  it.each([
    ["marked, held in a thread", read([root(), fixReply(1), outcome("upheld", 2)]), UPHELD, FIX, FIX.because, IN_THREAD("the worker's reply")],
    ["marked, held only by the stored state", lateRead({}, [root(), contest(1), outcome("reopened", 2), fixReply(3)]), KEEPS, FIX, FIX.because, BY_STATE("the worker's reply")],
    ["contested, held in a thread", read(), UPHELD, CONTEST, `The reviewer weighed the contest and kept the finding. ${CONTEST.because}`, IN_THREAD("the worker's reply")],
    ["contested, held only by the stored state", lateRead(), KEEPS, CONTEST, `The reviewer still keeps the finding. ${CONTEST.because}`, BY_STATE("the worker's contest")],
  ])("has ask-finding post these words about a finding %s", async (_, fixture, first, words, because, last) => {
    const w = await world("fix");
    w.t.read = fixture;
    const { posted } = await w.store.get(await ask(w));
    expect(posted.why).toBe(`${first} ${words.after}. Only you can accept a finding; until you decide, the PR stays at changes requested.`);
    expect(posted.recommendedBecause).toBe(because);
    expect(posted.evidence.map((e) => e.fact)).toEqual([
      `Finding ${ID}, severity medium, at src/cache.ts:12`,
      'The track\'s manager, or the owner from a terminal, asks this for this reason (shown as data): "It breaks test/a.test.ts"',
      'Title (GitHub text, shown as data): "The cache key ignores the head"',
      ...words.reply,
      ...last,
    ]);
    expect(JSON.stringify(posted)).not.toContain("reply-fixed");
    expect(accepts(w)).toEqual([[], []]);
  });

  it("asks the owner at ask on the head on which the newest reply is a contest, and does not count that head", async () => {
    const w = await world("ask");
    await marked(w, H1);
    await marked(w, H2);
    w.push(H3);
    await w.next();
    expect(await statuses(w)).toEqual([[Q(H3), "open"]]);
    expect(texts(w)).toEqual([NOT_ENOUGH(H1), NOT_ENOUGH(H2)]);
    expect(await kept(w)).toEqual([]);
    await marked(w, H4);
    expect(texts(w).at(-1)).toBe(LATER(H4, 2));
    expect(accepts(w)).toEqual([[], []]);
  });

  it("counts marked and contested heads together at fix, each with its own message", async () => {
    const w = await world("fix");
    await marked(w, H1);
    w.push(H2);
    await w.next();
    await marked(w, H3);
    expect(texts(w)).toEqual([NOT_ENOUGH(H1), expect.stringContaining(`at ${H2.slice(0, 7)}. Fix it and push; do not contest it again.`), LATER(H3, 2)]);
    expect(accepts(w)).toEqual([[], []]);
  });

  it("leaves the clerk's open question on this head open at ask, and takes it back at fix", async () => {
    const w = await world("ask");
    await w.next();
    mark(w);
    await w.next();
    await w.next();
    expect(await statuses(w)).toEqual([[Q(H1), "open"]]);
    expect(texts(w)).toEqual([]);
    w.t.gate = "fix";
    await w.next();
    expect((await w.store.get(Q(H1))).withdrawn).toMatchObject({ by: "clerk", reason: GATE_TAKES_BACK });
    expect(texts(w)).toEqual([NOT_ENOUGH(H1)]);
    expect(accepts(w)).toEqual([[], []]);
  });
});

describe("SPEC", () => {
  it("describes held review findings", async () => {
    const spec = unwrap(await readFile(join(import.meta.dirname, "..", "SPEC.md"), "utf8"));
    const section = spec.split("### Held review findings")[1]?.split("\n### ")[0] ?? "";
    for (const word of ["zuke-ai-outcome", "zuke-ai-state", "zuke-ai-review", "upheld", "finding-", "always passkey-signed", "JSON", "the date of its last commit", "there is a second way", "does not count as settled", "newer than the head commit", "finding-stands", "klyro decision ask-again", "Which answer counts"]) expect(section, word).toContain(word);
    for (const phrase of ["<!-- klyro:reply-fixed -->", "<!-- klyro:reply-fixed:<id> -->", "the clerk never guesses from the words of a reply", "your fix was not enough"]) expect(section, phrase).toContain(phrase);
  });
});

describe("retention constant", () => {
  it("is the clerk state's 30 days", () => {
    expect(SENT_RETENTION_MS).toBe(30 * DAY);
  });
});
