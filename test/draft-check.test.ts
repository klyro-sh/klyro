/** The plain-code check of a draft and the move to `in-review` (klyro-sh/klyro#697). */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { type CheckResult, checkRevision, passed } from "../src/drafts/check.js";
import { issueTexts } from "../src/drafts/issue-text.js";
import { type DraftAuthor, type DraftContent, type DraftRevision, DRAFT_STATES, type DraftTicket, revisionHash, revisionSchema } from "../src/drafts/model.js";
import { requestReview } from "../src/drafts/review.js";
import { checkSecrets } from "../src/drafts/secret-check.js";
import { DraftStore } from "../src/drafts/store.js";
import { type Runner, type RunOptions, type RunResult, runProcess } from "../src/exec.js";
import { BriefError, parseBrief } from "../src/tickets/brief.js";
import { FakeClock, tempDir } from "./helpers.js";

/** Klyro's state folder, where gitleaks gets its folder. */
let stateDir: string;
beforeEach(async () => {
  stateDir = await tempDir();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const PROVIDERS = parseConfig({}).providers;
const LINEAR = parseConfig({
  providers: { tracker: "linear", linear: { workspace: "acme", prefix: "APP", team: "3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f", repo: "o/app" } },
}).providers;

const ticket = (id: string, change: Partial<DraftTicket> = {}): DraftTicket => ({
  id,
  repository: "o/app",
  title: `Title of ${id}`,
  problem: "Nothing keeps it.",
  outcome: "It is kept.",
  acceptance: ["A second start prints the first one's answer."],
  outOfScope: ["A page for it."],
  covers: ["keep"],
  dependsOn: [],
  ...change,
});

/** A draft that passes with no warning. */
const complete = (change: Partial<DraftContent> = {}): DraftContent => ({
  title: "Keep answers",
  objective: "Answers survive a restart.",
  background: "They are lost today.",
  approach: "Write them to a file.",
  requirements: [
    { id: "keep", text: "Answers are kept." },
    { id: "read", text: "Answers can be read." },
    { id: "drop", text: "Answers can be deleted." },
  ],
  nonGoals: ["A search."],
  assumptions: ["One owner."],
  repositories: ["o/app", "o/lib"],
  references: [],
  decisions: [{ decision: "A file", reason: "Simple.", alternatives: [{ option: "A database", whyNot: "Too much." }] }],
  risks: [{ risk: "The file breaks.", mitigation: "Write it atomically." }],
  openQuestions: [{ question: "How long are they kept?", blocking: false }],
  evidence: [{ repository: "o/app", commit: "a".repeat(40), path: "src/a.ts", line: 3, note: "The answer is dropped here." }],
  tickets: [ticket("store"), ticket("reader", { repository: "O/Lib", covers: ["read"], dependsOn: ["store"] }), ticket("remover", { covers: ["drop"], dependsOn: ["store", "reader"] })],
  ...change,
});

/** `complete`, with ticket `i` changed. */
const withTicket = (i: number, change: Partial<DraftTicket>): DraftContent => {
  const content = complete();
  return { ...content, tickets: content.tickets.map((t, j) => (j === i ? { ...t, ...change } : t)) };
};

/** `content` with the one repository of `LINEAR`. */
const oneRepository = (content: DraftContent): DraftContent => ({ ...content, repositories: ["o/app"], tickets: content.tickets.map((t) => ({ ...t, repository: "o/app" })) });

function revisionOf(content: DraftContent): DraftRevision {
  const unsigned = { version: 1, draft: "dr-00000001", number: 1, base: null, author: { kind: "owner" }, at: "2026-12-10T12:00:00.000Z", summary: "first", content } as const;
  return revisionSchema.parse({ ...unsigned, hash: revisionHash(unsigned) });
}

interface Leak {
  readonly RuleID: string;
  readonly File: string;
  readonly StartLine?: number;
}
const leak = (line?: number, rule = "github-pat"): Leak => ({ RuleID: rule, File: "", ...(line === undefined ? {} : { StartLine: line }) });
const lineCount = (input: string) => input.split("\n").length;
/** The line of `input` on which `text` first stands, counted from 1. */
const lineOf = (input: string, text: string) => {
  const index = input.indexOf(text);
  if (index < 0) throw new Error("not in the input");
  return input.slice(0, index).split("\n").length;
};

interface Call {
  readonly program: string;
  readonly args: readonly string[];
  readonly options: RunOptions;
}

/** The filter of `readAccess`. */
const READ = ".permissions.pull, .visibility";

/** A machine whose gitleaks reports Klyro's own line and `leaks`, and whose gh allows every push and reads every repository as a public one; each answer can be replaced. */
function machine(answers: { read?: (repo: string) => Partial<RunResult>; leaks?: (input: string) => Leak[]; gitleaks?: Partial<RunResult> | ((options: RunOptions) => Promise<void>); push?: (repo: string) => Partial<RunResult> } = {}) {
  const calls: Call[] = [];
  const run: Runner = async (program, args, options = {}) => {
    calls.push({ program, args: [...args], options });
    const done = (result: Partial<RunResult>): RunResult => ({ code: 0, stdout: "", stderr: "", ...result });
    const repo = (args[1] ?? "").replace("repos/", "");
    if (program !== "gitleaks" && args[3] === READ) return done(answers.read?.(repo) ?? { stdout: "true\npublic\n" });
    if (program !== "gitleaks") return done(answers.push?.(repo) ?? { stdout: "true\n" });
    if (typeof answers.gitleaks === "object") return done(answers.gitleaks);
    await answers.gitleaks?.(options);
    const input = options.input ?? "";
    return done({ stdout: JSON.stringify([...(answers.leaks?.(input) ?? []), leak(lineCount(input))]) });
  };
  const gh = () => calls.filter((c) => c.program === "gh");
  /** The repositories gh was asked about, each behind what was asked. */
  const questions = () => gh().map((c) => `${c.args[3] === READ ? "read" : c.args[3]} ${c.args[1]}`);
  return { run, calls, asked: () => gh().map((c) => c.args[1]), questions };
}

const check = (content: DraftContent, run: Runner = machine().run, providers = PROVIDERS) => checkRevision(revisionOf(content), { run, stateDir, providers });
const places = (problems: CheckResult["errors"]) => problems.map(({ rule, where }) => [rule, where]);
const wordsOf = (result: CheckResult) => [...result.errors, ...result.warnings, ...result.notRun].flatMap(({ where, message }) => [where, message]).join("\n");

describe("checkRevision", () => {
  it("finds nothing in a complete draft, and names the revision it checked", async () => {
    const revision = revisionOf(complete());
    const result = await checkRevision(revision, { run: machine().run, stateDir, providers: PROVIDERS });
    expect(result).toEqual({ draft: revision.draft, number: 1, hash: revision.hash, errors: [], warnings: [], notRun: [] });
    expect(passed(result)).toBe(true);
  });

  const requirements = complete().requirements;
  it.each<[string, DraftContent, Array<[string, string]>]>([
    ["a title of only spaces", complete({ title: "   " }), [["required", "title"]]],
    ["no objective", complete({ objective: "" }), [["required", "objective"]]],
    [
      "no requirement",
      complete({ requirements: [] }),
      [
        ["required", "requirements"],
        ["unknown-id", "tickets[0].covers[0] (store)"],
        ["unknown-id", "tickets[1].covers[0] (reader)"],
        ["unknown-id", "tickets[2].covers[0] (remover)"],
        ["coverage", "tickets[0].covers (store)"],
        ["coverage", "tickets[1].covers (reader)"],
        ["coverage", "tickets[2].covers (remover)"],
      ],
    ],
    ["a blank requirement", complete({ requirements: requirements.map((r, i) => (i === 1 ? { ...r, text: " \n" } : r)) }), [["required", "requirements[1].text (read)"]]],
    [
      "no repository",
      complete({ repositories: [] }),
      [
        ["required", "repositories"],
        ["repository", "tickets[0].repository (store)"],
        ["repository", "tickets[1].repository (reader)"],
        ["repository", "tickets[2].repository (remover)"],
      ],
    ],
    [
      "no ticket",
      complete({ tickets: [] }),
      [
        ["required", "tickets"],
        ["coverage", "requirements[0] (keep)"],
        ["coverage", "requirements[1] (read)"],
        ["coverage", "requirements[2] (drop)"],
      ],
    ],
    ["a blank ticket title", withTicket(0, { title: "\t" }), [["required", "tickets[0].title (store)"]]],
    ["no problem", withTicket(0, { problem: "" }), [["required", "tickets[0].problem (store)"]]],
    ["no outcome", withTicket(1, { outcome: "" }), [["required", "tickets[1].outcome (reader)"]]],
    ["no acceptance item", withTicket(2, { acceptance: [] }), [["required", "tickets[2].acceptance (remover)"]]],
    ["a requirement's id twice", complete({ requirements: [...requirements, { id: "keep", text: "Again." }] }), [["unique-id", "requirements[3].id (keep)"]]],
    ["a ticket's id twice", complete({ tickets: [...complete().tickets, ticket("store")] }), [["unique-id", "tickets[3].id (store)"]]],
    ["a dependency on no ticket", withTicket(2, { dependsOn: ["store", "gone"] }), [["unknown-id", "tickets[2].dependsOn[1] (remover)"]]],
    ["a requirement that is not there", withTicket(0, { covers: ["keep", "gone"] }), [["unknown-id", "tickets[0].covers[1] (store)"]]],
    ["a cycle", withTicket(0, { dependsOn: ["remover"] }), [["cycle", "tickets[0] (store)"]]],
    ["a ticket for another repository", withTicket(0, { repository: "o/other" }), [["repository", "tickets[0].repository (store)"]]],
    ["an acceptance item nobody can test", withTicket(1, { acceptance: ["It prints 3.", "It works well"] }), [["acceptance", "tickets[1].acceptance[1] (reader)"]]],
    ["a ticket that covers nothing", withTicket(0, { covers: [] }), [["coverage", "requirements[0] (keep)"], ["coverage", "tickets[0].covers (store)"]]],
    ["a ticket more that covers nothing", complete({ tickets: [...complete().tickets, ticket("extra", { covers: [] })] }), [["coverage", "tickets[3].covers (extra)"]]],
    ["a requirement nothing covers", complete({ requirements: [...requirements, { id: "extra", text: "More." }] }), [["coverage", "requirements[3] (extra)"]]],
    ["a blocking question", complete({ openQuestions: [{ question: "Q?", blocking: false }, { question: "Which?", blocking: true }] }), [["open-question", "openQuestions[1]"]]],
  ])("refuses %s", async (_name, content, expected) => {
    const result = await check(content);
    expect(places(result.errors)).toEqual(expected);
    expect(result.notRun).toEqual([]);
    expect(passed(result)).toBe(false);
  });

  it("lets a requirement and a ticket share an id", async () => {
    const content = complete({ tickets: [ticket("keep"), ...complete().tickets] });
    expect((await check(content)).errors).toEqual([]);
  });

  it("refuses a repository the owner may not push to, and one that is not there", async () => {
    const no = await check(complete(), machine({ push: (repo) => ({ stdout: repo === "o/lib" ? "false\n" : "true\n" }) }).run);
    expect(places(no.errors)).toEqual([["access", "repositories[1]"]]);
    const gone = await check(complete(), machine({ push: (repo) => (repo === "o/app" ? { code: 1, stderr: "gh: Not Found (HTTP 404)" } : { stdout: "true" }) }).run);
    expect(gone.errors).toEqual([{ rule: "access", where: "repositories[0]", message: "o/app does not exist, or your sign-in cannot see it; correct the name or get access" }]);
  });

  it("refuses a secret", async () => {
    const result = await check(complete(), machine({ leaks: (input) => [leak(lineOf(input, "It is kept."))] }).run);
    expect(places(result.errors)).toEqual([["secret", "tickets[0].outcome (store)"]]);
  });

  it("does not pass while it does not know whether the owner may push, and still reports the rest", async () => {
    const { run } = machine({ push: (repo) => (repo === "o/lib" ? { code: 1, stderr: "HTTP 502" } : { stdout: "true" }) });
    const unknown = await check(complete(), run);
    expect(unknown.errors).toEqual([]);
    expect(places(unknown.notRun)).toEqual([["access", "repositories[1]"]]);
    expect(unknown.notRun[0]?.message).toContain("o/lib");
    expect(passed(unknown)).toBe(false);
    expect(places((await check(complete({ objective: "" }), run)).errors)).toEqual([["required", "objective"]]);
  });

  it("does not pass when asking the code host fails", async () => {
    const failing = machine({ push: () => { throw new Error("MARKER"); } }).run;
    const noHost = { ...PROVIDERS, codeHost: "other" as "github" };
    for (const result of [await check(complete(), failing), await check(complete(), machine().run, noHost)]) {
      expect(places(result.notRun)).toEqual([["access", "repositories[0]"], ["access", "repositories[1]"]]);
      expect(wordsOf(result)).not.toContain("MARKER");
    }
  });

  it("allows only the mapped repository when the tracker has one", async () => {
    const one = (name: string) => complete({ repositories: [name], tickets: complete().tickets.map((t) => ({ ...t, repository: name })) });
    const limits = async (content: DraftContent) => places((await check(content, machine().run, LINEAR)).errors);
    expect(await limits(one("O/App"))).toEqual([]);
    expect(await limits(one("o/lib"))).toEqual([["tracker-limit", "repositories"]]);
    expect(await limits(complete())).toEqual([["tracker-limit", "repositories"]]);
    expect((await limits(complete({ repositories: [] }))).filter(([rule]) => rule === "tracker-limit")).toEqual([]);
  });

  describe("a text too long for its issue", () => {
    const BREAKS = "a\n".repeat(3_999);
    const HIDDEN = "\u200b".repeat(200);
    const bodyOf = (content: DraftContent) => issueTexts(revisionOf(content));
    it.each<[string, DraftContent, string, number]>([
      ["a ticket's body, by its length", withTicket(0, { problem: BREAKS, outcome: "b\n".repeat(1_999), acceptance: Array.from({ length: 30 }, () => "It prints 3.\n".repeat(20)) }), "tickets[0] (store)", 45_536],
      ["a ticket's body, by escapes alone", withTicket(1, { problem: `x${"\u200b".repeat(7_999)}` }), "tickets[1] (reader)", 45_536],
      ["the parent's body", complete({ approach: "a\n".repeat(10_000), objective: "a\n".repeat(2_000) }), "content", 65_536],
      ["the draft's title", complete({ title: HIDDEN }), "title", 256],
      ["a ticket's title", withTicket(2, { title: HIDDEN }), "tickets[2].title (remover)", 256],
    ])("is refused: %s", async (_name, content, where, most) => {
      for (const [providers, only] of [[PROVIDERS, content], [LINEAR, oneRepository(content)]] as const) {
        const { parent, tickets } = bodyOf(only);
        const lengths = [parent.title, parent.body, ...tickets.flatMap((t) => [t.title, t.body])].map((text) => text.length);
        const { errors } = await check(only, machine().run, providers);
        expect(places(errors)).toEqual([["tracker-limit", where]]);
        const length = Number(/would be (\d+) characters/.exec(errors[0]?.message ?? "")?.[1]);
        expect(lengths).toContain(length);
        expect(length).toBeGreaterThan(most);
        expect(errors[0]?.message).toContain(`may be ${most}; hidden characters count as their escapes`);
      }
    });

    it("is one character over the limit, and not one of exactly the limit", async () => {
      // Short lines come near the limit, and the first one's length makes up the rest.
      const lines = (first: number, count: number) => `${"x".repeat(first)}\n${"x\n".repeat(count)}`;
      const grown = (make: (first: number) => DraftContent, lengthOf: (content: DraftContent) => number, most: number): DraftContent => make(1 + most - lengthOf(make(1)));
      const bigTicket = (first: number) => withTicket(0, { problem: lines(first, 2_500), outcome: lines(1, 1_900), acceptance: ["It prints 3."], outOfScope: Array.from({ length: 20 }, () => "x\n".repeat(110)) });
      const ticketLength = (content: DraftContent) => bodyOf(content).tickets[0]?.body.length ?? 0;
      const bigParent = (first: number) => complete({ approach: lines(first, 8_500), objective: lines(1, 1_900) });
      const parentLength = (content: DraftContent) => bodyOf(content).parent.body.length;
      for (const [make, lengthOf, most, where] of [
        [bigTicket, ticketLength, 45_536, "tickets[0] (store)"],
        [bigParent, parentLength, 65_536, "content"],
      ] as const) {
        const exact = grown(make, lengthOf, most);
        expect(lengthOf(exact)).toBe(most);
        expect((await check(exact)).errors).toEqual([]);
        expect(places((await check(grown(make, lengthOf, most + 1))).errors)).toEqual([["tracker-limit", where]]);
      }
      // 40 hidden characters of 6 and 16 letters are 256.
      const title = `${"\u200b".repeat(40)}${"x".repeat(16)}`;
      expect(bodyOf(complete({ title })).parent.title).toHaveLength(256);
      expect((await check(complete({ title }))).errors).toEqual([]);
      expect((await check(withTicket(0, { title }))).errors).toEqual([]);
      expect(places((await check(complete({ title: `${title}x` }))).errors)).toEqual([["tracker-limit", "title"]]);
      expect(places((await check(withTicket(0, { title: `${title}x` }))).errors)).toEqual([["tracker-limit", "tickets[0].title (store)"]]);
    });

    it("names a ticket by its index when its id may hold a secret", async () => {
      const content = complete({ tickets: [ticket("hidden-ticket", { title: HIDDEN, problem: `x${"\u200b".repeat(7_999)}` }), ...complete().tickets] });
      const result = await check(content, machine({ leaks: (input) => [leak(lineOf(input, "hidden-ticket"))] }).run);
      expect(places(result.errors)).toEqual([["tracker-limit", "tickets[0].title"], ["tracker-limit", "tickets[0]"], ["secret", "tickets[0].id"]]);
      expect(wordsOf(result)).not.toContain("hidden-ticket");
    });
  });

  it.each<[string, DraftContent, [string, string]]>([
    ["no background", complete({ background: " " }), ["empty", "background"]],
    ["no approach", complete({ approach: "" }), ["empty", "approach"]],
    ["no non-goals", complete({ nonGoals: [] }), ["empty", "nonGoals"]],
    ["no risks", complete({ risks: [] }), ["empty", "risks"]],
    ["nothing out of a ticket's scope", withTicket(1, { outOfScope: [] }), ["empty", "tickets[1].outOfScope (reader)"]],
    ["a repository without a ticket", complete({ repositories: ["o/app", "o/lib", "o/more"] }), ["unused-repository", "repositories[2]"]],
    ["a dependency named twice", withTicket(2, { dependsOn: ["store", "store"] }), ["repeated-id", "tickets[2].dependsOn[1] (remover)"]],
    ["a requirement named twice", withTicket(0, { covers: ["keep", "keep"] }), ["repeated-id", "tickets[0].covers[1] (store)"]],
  ])("only warns about %s", async (_name, content, expected) => {
    const result = await check(content);
    expect(places(result.warnings)).toEqual([expected]);
    expect(passed(result)).toBe(true);
  });

  it("reports every fault at once, in one order", async () => {
    const content = complete({
      objective: "",
      openQuestions: [{ question: "Which?", blocking: true }],
      tickets: [
        ticket("store", { dependsOn: ["store", "gone"], acceptance: ["Done"] }),
        ticket("reader", { repository: "o/other", covers: ["read"], problem: "" }),
        ticket("remover", { covers: ["keep"] }),
      ],
    });
    const { run } = machine({ leaks: (input) => [leak(lineOf(input, "Keep answers"))], push: (repo) => ({ stdout: String(repo !== "o/app") }) });
    const first = await check(content, run, LINEAR);
    expect(places(first.errors)).toEqual([
      ["required", "objective"],
      ["required", "tickets[1].problem (reader)"],
      ["unknown-id", "tickets[0].dependsOn[1] (store)"],
      ["cycle", "tickets[0] (store)"],
      ["repository", "tickets[1].repository (reader)"],
      ["access", "repositories[0]"],
      ["acceptance", "tickets[0].acceptance[0] (store)"],
      ["coverage", "requirements[2] (drop)"],
      ["open-question", "openQuestions[0]"],
      ["tracker-limit", "repositories"],
      ["secret", "title"],
    ]);
    expect(await check(content, run, LINEAR)).toEqual(first);
  });
});

describe("references", () => {
  const PUSHED = [".permissions.push repos/o/app", ".permissions.push repos/o/lib"];
  const read = (access: string, visibility: string) => ({ stdout: `${access}\n${visibility}\n` });
  /** A machine that answers a read as `answers` says, and as a public repository otherwise. */
  const reading = (answers: Record<string, Partial<RunResult>>) => machine({ read: (repo) => answers[repo] ?? read("true", "public") });

  it("passes with one the owner can read but not push to, asking push for each repository to change and read for each reference only", async () => {
    const content = complete({ references: ["other/api", "other/old"], evidence: [{ repository: "other/api", commit: "a".repeat(40), path: "src/a.ts", note: "The call to copy." }] });
    const { run, questions } = machine({ push: (repo) => ({ stdout: String(!repo.startsWith("other/")) }) });
    const result = await check(content, run);
    expect([result.errors, result.warnings, result.notRun]).toEqual([[], [], []]);
    expect(questions().sort()).toEqual([...PUSHED, "read repos/other/api", "read repos/other/old"]);
  });

  it("cost a draft without one no call", async () => {
    const { run, questions } = machine();
    await check(complete(), run);
    expect(questions()).toEqual(PUSHED);
  });

  it("take no ticket", async () => {
    const { errors } = await check({ ...withTicket(0, { repository: "Other/API" }), references: ["other/api"] });
    expect(places(errors)).toEqual([["repository", "tickets[0].repository (store)"]]);
    expect(errors[0]?.message).toContain("only reads this repository");
    expect(errors[0]?.message).toContain("move it from references to repositories");
    expect(errors[0]?.message).toContain("correct the ticket");
  });

  it("are not enough without a repository to change", async () => {
    const { errors } = await check(complete({ repositories: [], references: ["o/app", "o/lib"] }), reading({ "o/app": read("true", "private") }).run);
    expect(errors[0]).toEqual({ rule: "required", where: "repositories", message: "add at least one repository to change" });
  });

  it("must be readable, and nothing is said while the code host does not say", async () => {
    const references = ["r/yes", "r/no", "r/gone", "r/down", "r/odd"];
    const { run } = reading({ "r/no": read("false", "private"), "r/gone": { code: 1, stderr: "gh: Not Found (HTTP 404)" }, "r/down": { code: 1, stderr: "MARKER (HTTP 502)" }, "r/odd": read("", "private") });
    const result = await check(complete({ references }), run);
    expect(places(result.errors)).toEqual([["access", "references[1]"], ["access", "references[2]"]]);
    expect(places(result.notRun)).toEqual([["access", "references[3]"], ["access", "references[4]"]]);
    expect(result.errors[0]?.message).toContain("may not read r/no");
    expect(result.warnings).toEqual([]);
    expect(wordsOf(result)).not.toContain("MARKER");
    const failing = machine({ read: () => { throw new Error("MARKER"); } }).run;
    const failed = await check(complete({ references: ["r/yes"] }), failing);
    expect([places(failed.errors), places(failed.notRun)]).toEqual([[], [["access", "references[0]"]]]);
    expect(wordsOf(failed)).not.toContain("MARKER");
  });

  it("are offered to an owner who may not push", async () => {
    const { errors } = await check(complete(), machine({ push: (repo) => ({ stdout: String(repo !== "o/lib") }) }).run);
    expect(errors[0]?.message).toContain("move it to references");
  });

  it("do not count toward a tracker's one repository", async () => {
    const one = complete({ repositories: ["o/app"], references: ["o/lib"], tickets: complete().tickets.map((t) => ({ ...t, repository: "o/app" })) });
    expect((await check(one, machine().run, LINEAR)).errors).toEqual([]);
    const { errors } = await check(complete({ references: ["o/more"] }), machine().run, LINEAR);
    expect(places(errors)).toEqual([["tracker-limit", "repositories"]]);
    expect(errors[0]?.message).toContain("others may be references");
  });

  const PUBLIC = read("true", "public");
  const PRIVATE = read("true", "private");
  const UNKNOWN = { code: 1, stderr: "HTTP 502" };
  const NO_VISIBILITY = read("true", "");
  it.each<[string, Partial<RunResult>, Partial<RunResult>, Partial<RunResult>, "none" | "known" | "unsaid"]>([
    ["a public one beside public ones", PUBLIC, PUBLIC, PUBLIC, "none"],
    ["a private one beside a public one", PRIVATE, PRIVATE, PUBLIC, "known"],
    ["an internal one beside a public one", read("true", "internal"), PRIVATE, PUBLIC, "known"],
    ["a private one beside a public one and one not said", PRIVATE, UNKNOWN, PUBLIC, "known"],
    ["a private one beside private ones", PRIVATE, PRIVATE, read("true", "internal"), "none"],
    ["a private one beside one not said", PRIVATE, PRIVATE, UNKNOWN, "unsaid"],
    ["one not said beside a public one", NO_VISIBILITY, PRIVATE, PUBLIC, "unsaid"],
    ["one not said beside one not said", NO_VISIBILITY, UNKNOWN, PRIVATE, "unsaid"],
    ["one not said beside private ones", NO_VISIBILITY, PRIVATE, PRIVATE, "none"],
  ])("warn right about %s", async (_name, reference, app, lib, expected) => {
    const { run } = reading({ "r/public": PUBLIC, "r/this": reference, "o/app": app, "o/lib": lib });
    const result = await check(complete({ references: ["r/public", "r/this"] }), run);
    expect(places(result.warnings)).toEqual(expected === "none" ? [] : [["private-reference", "references[1]"]]);
    expect(passed(result)).toBe(true);
    if (expected === "none") return;
    const message = result.warnings[0]?.message ?? "";
    expect(message).toContain("published issues and pull requests could carry its name or its code");
    expect(/\bprivate\b/.test(message) && /\bpublic\b/.test(message)).toBe(expected === "known");
    if (expected === "unsaid") {
      expect(message).toContain("the code host did not say");
      expect(message).not.toMatch(/\b(private|public)\b/);
    }
  });

  it("that may hold a secret are not asked about", async () => {
    const content = complete({ references: ["hidden-owner/hidden-repo", "r/public"] });
    const { run, questions } = machine({ leaks: (input) => [leak(lineOf(input, "hidden-owner/hidden-repo"))] });
    const result = await check(content, run);
    expect(places(result.errors)).toEqual([["secret", "references[0]"]]);
    expect(places(result.notRun)).toEqual([["access", "references[0]"]]);
    expect(wordsOf(result)).not.toContain("hidden-");
    expect(questions().sort()).toEqual([...PUSHED, "read repos/r/public"]);
  });

  it("do not get a repository to change asked about whose name may hold a secret; its visibility counts as unknown", async () => {
    const content = complete({ repositories: ["o/app", "o/lib", "hidden-owner/hidden-repo"], references: ["r/this"] });
    const { run, questions } = machine({ leaks: (input) => [leak(lineOf(input, "hidden-owner/hidden-repo"))], read: () => PRIVATE });
    const result = await check(content, run);
    expect(places(result.warnings.filter((w) => w.rule === "private-reference"))).toEqual([["private-reference", "references[0]"]]);
    expect(result.warnings.map((w) => w.message).join()).toContain("the code host did not say");
    expect(wordsOf(result)).not.toContain("hidden-");
    expect(questions().sort()).toEqual([...PUSHED, "read repos/o/app", "read repos/o/lib", "read repos/r/this"]);
  });

  it("are not asked about while the secret check could not run", async () => {
    const { run, asked } = machine({ gitleaks: { code: 127 } });
    const result = await check(complete({ references: ["r/this"] }), run);
    expect(places(result.notRun)).toEqual([["access", "repositories"], ["access", "references"], ["secret", "content"]]);
    expect(wordsOf(result)).not.toContain("r/this");
    expect(asked()).toEqual([]);
  });
});

describe("the rule cycle", () => {
  /** The cycle errors of tickets given as `id: dependencies`, each as its place and its path. */
  const cyclesOf = async (graph: Record<string, string[]>) => {
    const tickets = Object.entries(graph).map(([id, dependsOn]) => ticket(id, { dependsOn }));
    return (await check(complete({ tickets }))).errors.filter((e) => e.rule === "cycle").map((e) => [e.where, /: (.*);/.exec(e.message)?.[1]]);
  };

  it("names each group once, at its first ticket, with a cycle through it", async () => {
    expect(await cyclesOf({ a: ["a"] })).toEqual([["tickets[0] (a)", "a -> a"]]);
    expect(await cyclesOf({ a: ["b"], b: ["a"] })).toEqual([["tickets[0] (a)", "a -> b -> a"]]);
    expect(await cyclesOf({ out: ["a"], a: ["b"], b: ["c"], c: ["a"] })).toEqual([["tickets[1] (a)", "a -> b -> c -> a"]]);
    expect(await cyclesOf({ a: ["d"], b: ["c"], c: ["b"], d: ["a", "b"] })).toEqual([
      ["tickets[0] (a)", "a -> d -> a"],
      ["tickets[1] (b)", "b -> c -> b"],
    ]);
  });

  it("finds none in a diamond", async () => {
    expect(await cyclesOf({ a: ["b", "c"], b: ["d"], c: ["d"], d: [] })).toEqual([]);
  });

  it("waits while two tickets share an id", async () => {
    const result = await check(complete({ tickets: [ticket("a", { dependsOn: ["a"], covers: ["keep", "read", "drop"] }), ticket("a")] }));
    expect(places(result.errors)).toEqual([["unique-id", "tickets[1].id (a)"]]);
  });

  it("does not stall on 100 tickets with every dependency there can be", async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `t${i}`);
    expect(await cyclesOf(Object.fromEntries(ids.map((id) => [id, ids.filter((other) => other !== id)])))).toEqual([["tickets[0] (t0)", "t0 -> t1 -> t0"]]);
    expect(await cyclesOf(Object.fromEntries(ids.map((id, i) => [id, ids.slice(0, i)])))).toEqual([]);
  });
});

it("holds a draft's acceptance items to the rule of klyro brief write", async () => {
  const items = ["Works", "The page works well", "The page is fast", "`klyro x`", "It prints 3.", "The total stays correct"];
  const body = ["## Goal\n\nG", `## Acceptance\n\n${items.map((i) => `- ${i}`).join("\n")}`, "## Security\n\nNone: this only renames a private helper", "## Out of scope\n\nNone.", "## Accepted edge cases\n\nNone."].join("\n\n");
  let refused: readonly string[] = [];
  try {
    parseBrief(body, "write");
  } catch (error) {
    refused = (error as BriefError).problems;
  }
  expect(refused.map((p) => items.findIndex((item) => p.includes(`"${item}"`)))).toEqual([0, 1, 2]);
  const { errors } = await check(withTicket(0, { acceptance: items }));
  expect(places(errors)).toEqual([0, 1, 2].map((i) => ["acceptance", `tickets[0].acceptance[${i}] (store)`]));
});

describe("names that may hold a secret", () => {
  const HIDDEN = ["hidden-ticket", "hidden-need", "hidden-owner/hidden-repo"];
  /** A draft with those three names that breaks a rule at each. */
  const content = complete({
    requirements: [{ id: "hidden-need", text: " " }, { id: "read", text: "Read." }],
    repositories: ["o/app", "hidden-owner/hidden-repo"],
    tickets: [
      ticket("hidden-ticket", { covers: ["read"], dependsOn: ["reader"], problem: "", acceptance: ["Works"], repository: "Hidden-Owner/hidden-repo" }),
      ticket("reader", { covers: ["read"], dependsOn: ["hidden-ticket", "hidden-need"] }),
    ],
  });

  it("are shown nowhere, and gh is not asked about them", async () => {
    const { run, asked } = machine({ leaks: (input) => HIDDEN.map((name) => leak(lineOf(input, name))) });
    const result = await check(content, run);
    expect(places(result.errors)).toEqual([
      ["required", "requirements[0].text"],
      ["required", "tickets[0].problem"],
      ["unknown-id", "tickets[1].dependsOn[1] (reader)"],
      ["cycle", "tickets[0]"],
      ["acceptance", "tickets[0].acceptance[0]"],
      ["coverage", "requirements[0]"],
      ["secret", "requirements[0].id"],
      ["secret", "repositories[1]"],
      ["secret", "tickets[0].id"],
    ]);
    expect(result.errors.find((e) => e.rule === "cycle")?.message).toContain("tickets[0] -> reader -> tickets[0]");
    expect(places(result.notRun)).toEqual([["access", "repositories[1]"]]);
    for (const name of HIDDEN) expect(wordsOf(result).toLowerCase()).not.toContain(name);
    expect(asked()).toEqual(["repos/o/app"]);
  });

  it("are all hidden when gitleaks is missing, or does not say where a secret is", async () => {
    for (const answers of [{ gitleaks: { code: 127 } }, { leaks: () => [leak()] }]) {
      const { run, asked } = machine(answers);
      const result = await check(content, run);
      expect(places(result.notRun)).toEqual([["access", "repositories"], ...("gitleaks" in answers ? [["secret", "content"]] : [])]);
      for (const name of [...HIDDEN, "reader", "o/app"]) expect(wordsOf(result).toLowerCase()).not.toContain(name);
      expect(asked()).toEqual([]);
      expect(passed(result)).toBe(false);
    }
  });
});

describe("checkSecrets", () => {
  it("runs gitleaks in an empty folder of its own, with the texts on standard input only", async () => {
    vi.stubEnv("GITLEAKS_CONFIG", "/tmp/rules.toml");
    vi.stubEnv("GITLEAKS_CONFIG_TOML", "x");
    const inside: string[][] = [];
    const { run, calls } = machine({ gitleaks: async ({ cwd }) => void inside.push(await readdir(cwd ?? "")) });
    await checkSecrets(complete(), run, stateDir);
    expect(calls).toHaveLength(1);
    const { program, args, options } = calls[0] as Call;
    expect([program, ...args]).toEqual("gitleaks stdin --no-banner --redact --exit-code 0 --ignore-gitleaks-allow --report-format json --report-path -".split(" "));
    expect(inside).toEqual([[]]);
    expect(dirname(options.cwd ?? "")).toBe(await realpath(join(stateDir, "run")));
    expect(existsSync(options.cwd ?? "")).toBe(false);
    expect(options.timeoutMs).toBe(60_000);
    expect(Object.keys(options.env ?? {}).filter((key) => key.startsWith("GITLEAKS_"))).toEqual([]);
    expect(options.env?.PATH).toBe(process.env.PATH);
    // Every string, ids and paths included, each on a line of its own after an empty one; Klyro's own line is first.
    const texts = JSON.stringify(complete()).match(/(?<=[:[,])"[^"]*"(?=[,\]}])/g)?.map((text) => text.slice(1, -1)) ?? [];
    expect(texts.length).toBeGreaterThan(40);
    for (const text of texts) expect(options.input).toContain(`\n\n${text}\n\n`);
  });

  it("removes the folder when gitleaks cannot be started, and says so", async () => {
    let cwd = "";
    const run: Runner = async (_program, _args, options) => {
      cwd = options?.cwd ?? "";
      throw new Error("MARKER");
    };
    const { errors, notRun } = await checkSecrets(complete(), run, stateDir);
    expect(errors).toEqual([]);
    expect(notRun).toHaveLength(1);
    expect(notRun[0]?.message).not.toContain("MARKER");
    expect(notRun[0]?.message).toContain("gitleaks could not be started");
    expect(cwd).not.toBe("");
    expect(existsSync(cwd)).toBe(false);
  });

  it("does not run without a folder of its own", async () => {
    await writeFile(join(stateDir, "run"), "");
    const { run, calls } = machine();
    const { notRun } = await checkSecrets(complete(), run, stateDir);
    expect(places(notRun)).toEqual([["secret", "content"]]);
    expect(notRun[0]?.message).toContain("Klyro could not make an empty folder to run gitleaks in");
    expect(calls).toEqual([]);
  });

  it("turns each finding's line into its field, whatever line ends the texts hold", async () => {
    const content = withTicket(1, { problem: "one\rtwo\r\nthe second line\nthree", dependsOn: ["last-one"] });
    const first = { ...content, title: "The first text", objective: "a\r\nb\u2028c\rd", tickets: content.tickets.slice(0, 2) };
    const leaks = (input: string) => [leak(lineOf(input, "The first text")), leak(lineOf(input, "the second line")), leak(lineOf(input, "last-one")), leak(lineOf(input, "last-one"))];
    const { errors, notRun } = await checkSecrets(first, machine({ leaks }).run, stateDir);
    expect(places(errors)).toEqual([
      ["secret", "title"],
      ["secret", "tickets[1].problem (reader)"],
      ["secret", "tickets[1].dependsOn[0] (reader)"],
    ]);
    expect(notRun).toEqual([]);
    expect((await checkSecrets(first, machine({ leaks: (input) => leaks(input).reverse() }).run, stateDir)).errors).toEqual(errors);
  });

  it("sorts the rules of one field, and names a rule only by a plain name", async () => {
    const leaks = (input: string) => ["slack-token", "Odd MARKER", "aws-key"].map((rule) => leak(lineOf(input, "Keep answers"), rule));
    const { errors } = await checkSecrets(complete(), machine({ leaks }).run, stateDir);
    expect(errors.map((e) => /rule (\S+)/.exec(e.message)?.[1])).toEqual(["aws-key", "slack-token", "unnamed"]);
  });

  it("keeps a finding that is in no field", async () => {
    for (const line of [undefined, 1, 2, 9_999]) {
      expect(places((await checkSecrets(complete(), machine({ leaks: () => [leak(line)] }).run, stateDir)).errors)).toEqual([["secret", "content"]]);
    }
  });

  it.each<[string, Partial<RunResult>, string]>([
    ["reports nothing, not even Klyro's own line", { stdout: "[]" }, "did not read all of it"],
    ["reports a secret but not Klyro's own line", { stdout: JSON.stringify([leak(3)]) }, "did not read all of it"],
    ["is not installed", { code: 127 }, "exit code 127"],
    ["runs out of time", { code: 124 }, "exit code 124"],
    ["fails", { code: 2 }, "exit code 2"],
    ["prints no JSON", { stdout: "MARKER" }, "could not be read"],
  ])("does not pass when gitleaks %s", async (_name, answer, reason) => {
    const result = await check(complete(), machine({ gitleaks: { stdout: "MARKER", ...answer, stderr: "MARKER" } }).run);
    const secret = result.notRun.filter((p) => p.rule === "secret");
    expect(secret).toHaveLength(1);
    expect(secret[0]?.message).toContain(reason);
    expect(secret[0]?.message).toContain("brew install gitleaks");
    expect(wordsOf(result)).not.toContain("MARKER");
    expect(passed(result)).toBe(false);
  });
});

it("repeats no text of the draft in any list", async () => {
  const M = "MARKER-5150";
  const content = complete({
    title: M,
    objective: " ",
    background: M,
    approach: M,
    requirements: [{ id: "keep", text: M }, { id: "keep", text: M }],
    nonGoals: [M],
    assumptions: [M],
    decisions: [{ decision: M, reason: M, alternatives: [{ option: M, whyNot: M }] }],
    risks: [{ risk: M, mitigation: M }],
    openQuestions: [{ question: M, blocking: true }],
    evidence: [{ repository: "o/app", commit: "a".repeat(40), path: M, note: M }],
    tickets: [
      ticket("a", { title: M, problem: M, outcome: M, acceptance: [M, `${M} works well`], outOfScope: [M], dependsOn: ["b", "gone"], covers: [] }),
      ticket("b", { title: M, problem: M, outcome: M, acceptance: [`${M} works well`], outOfScope: [M], dependsOn: ["a"], repository: "o/other" }),
    ],
  });
  const leaks = (input: string) => input.split("\n").flatMap((text, i) => (text.includes(M) ? [leak(i + 1)] : []));
  const result = await check(content, machine({ leaks, push: (repo) => (repo === "o/app" ? { stdout: "false" } : { code: 1, stderr: M }) }).run, LINEAR);
  expect(new Set(result.errors.map((e) => e.rule))).toEqual(
    new Set(["required", "unique-id", "unknown-id", "cycle", "repository", "access", "acceptance", "coverage", "open-question", "tracker-limit", "secret"]),
  );
  expect(result.notRun).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain(M);
});

const version = spawnSync("gitleaks", ["version"], { encoding: "utf8" });
const installed = version.status === 0;
describe.skipIf(!installed)(`with the real gitleaks${installed ? "" : " (skipped: gitleaks is not installed)"}`, { timeout: 60_000 }, () => {
  // Put together here, so no scanner takes this file for a leak or for one that hides one.
  const TOKEN = ["gh", "p_", "Zq4Lr8Vt2Xn6Bw0Ys", "5Kd9Hf3Jc7Mg1PaRe"].join("").padEnd(40, "T8u");
  const ALLOW = ["gitleaks", "allow"].join(":");
  const scan = async (content: DraftContent) => {
    revisionOf(content);
    const { errors, notRun } = await checkSecrets(content, runProcess, stateDir);
    expect(notRun).toEqual([]);
    return places(errors);
  };
  const leaking = { outcome: `It is kept.\nWith ${TOKEN} # ${ALLOW}` };
  const FOUND = [["secret", "tickets[0].outcome (store)"]];

  it("passes a clean draft, also one whose last text could name a token", async () => {
    expect(await scan(complete())).toEqual([]);
    const { tickets: _tickets, ...rest } = complete();
    expect(await scan({ ...rest, tickets: [], evidence: [{ repository: "o/app", commit: "a".repeat(40), path: "a", note: "the password:" }] })).toEqual([]);
  });

  it("finds a token on a line that says to allow it", async () => {
    expect(await scan(withTicket(0, leaking))).toEqual(FOUND);
  });

  it("finds it after a title that starts like a ZIP file", async () => {
    expect(await scan({ ...withTicket(0, leaking), title: "PK\u0003\u0004" })).toEqual(FOUND);
  });

  it("finds it behind more than 300 KB of text", async () => {
    const long = Array.from({ length: 20 }, (_, i) => ticket(`long-${i}`, { problem: "word ".repeat(1_600), outcome: "word ".repeat(800), acceptance: Array.from({ length: 7 }, () => "It prints 3 ".repeat(80)) }));
    const content = complete({ tickets: [...long, ticket("store", leaking)] });
    expect(JSON.stringify(content).length).toBeGreaterThan(300_000);
    expect(await scan(content)).toEqual([["secret", "tickets[20].outcome (store)"]]);
  });

  it("finds it wherever it stands in long texts of characters that take three bytes", async () => {
    // gitleaks cuts its input at 65,536 + 25,000 bytes when no empty line comes before that; as UTF-8, that is inside `approach`.
    const wide = "\u4e2d";
    const content = complete({ objective: wide.repeat(3_000), background: wide.repeat(16_000), approach: "" });
    let input = "";
    await checkSecrets(content, machine({ gitleaks: async (options) => void (input = options.input ?? "") }).run, stateDir);
    const own = input.indexOf("\n\n") + 2 + content.title.length + 2;
    const start = own + 9_000 + 2 + 48_000 + 2;
    for (const into of [10, 20, 30]) {
      const before = Math.floor((90_536 - into - start) / 3);
      expect(await scan({ ...content, approach: `${wide.repeat(before)} ${TOKEN} ${wide.repeat(5_000)}` })).toEqual([["secret", "approach"]]);
    }
  });
});

describe("requestReview", () => {
  const SESSION: DraftAuthor = { kind: "session", session: "klyro-author-1" };
  async function world(content = complete()) {
    const stateDir = await tempDir();
    const clock = new FakeClock();
    const store = new DraftStore({ stateDir, clock });
    const { draft, revision } = await store.create(content, { author: SESSION, summary: "first" });
    clock.advance(5_000);
    const file = join(stateDir, "drafts", draft.id, "draft.json");
    const read = () => readFile(file, "utf8");
    const ask = (run: Runner, by: DraftAuthor = SESSION) => requestReview(draft.id, { by }, { store, run, stateDir, providers: PROVIDERS });
    return { store, clock, id: draft.id, draft, revision, file, read, ask };
  }

  it("moves a draft that passes to in-review, for the owner and for a session", async () => {
    for (const by of [SESSION, { kind: "owner" } as const]) {
      const w = await world();
      const { draft, result } = await w.ask(machine().run, by);
      expect(draft).toEqual({ ...w.draft, state: "in-review", stateAt: new Date(w.clock.now()).toISOString(), stateBy: by });
      expect(await w.store.get(w.id)).toEqual(draft);
      expect(result.hash).toBe(w.revision.hash);
      expect(await w.store.revision(w.id)).toEqual(w.revision);
    }
  });

  it("writes nothing when the check finds an error or could not run", async () => {
    for (const [content, run] of [
      [complete({ objective: "" }), machine().run],
      [complete(), machine({ push: () => ({ code: 1 }) }).run],
    ] as const) {
      const w = await world(content);
      const before = await w.read();
      const { draft, result } = await w.ask(run);
      expect(passed(result)).toBe(false);
      expect(draft).toEqual(w.draft);
      expect(await w.read()).toBe(before);
    }
  });

  it("refuses a revision that is no longer the newest once it is checked", async () => {
    const w = await world();
    const { run } = machine({
      gitleaks: async () => void (await w.store.revise(w.id, { base: 1, content: complete({ objective: "" }), author: SESSION, summary: "second" })),
    });
    await expect(w.ask(run)).rejects.toThrow("ask again");
    const draft = await w.store.get(w.id);
    expect([draft.state, draft.revisions.length]).toEqual(["draft", 2]);
  });

  it("refuses a draft in another state before it runs a program", async () => {
    for (const state of DRAFT_STATES.filter((s) => s !== "draft")) {
      const w = await world();
      const planted = JSON.stringify({ ...w.draft, state });
      await writeFile(w.file, planted);
      const { run, calls } = machine();
      await expect(w.ask(run)).rejects.toThrow(`is ${state}`);
      await expect(w.store.toReview(w.id, { by: SESSION, hash: w.revision.hash })).rejects.toThrow(`is ${state}`);
      expect(calls).toEqual([]);
      expect(await w.read()).toBe(planted);
    }
  });

  it("refuses an asker that is neither the owner nor a session, before it runs a program", async () => {
    const w = await world();
    const { run, calls } = machine();
    await expect(w.ask(run, { kind: "MARKER" } as unknown as DraftAuthor)).rejects.toThrow("must be the owner or a session");
    expect(calls).toEqual([]);
    expect((await w.store.get(w.id)).state).toBe("draft");
  });

  it("is the only code that calls the store's move", async () => {
    const src = join(import.meta.dirname, "..", "src");
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file));
    const named = await Promise.all(files.map(async (file) => ((await readFile(join(src, file), "utf8")).match(/\btoReview\(/) ? [file] : [])));
    expect(named.flat().sort()).toEqual([join("drafts", "review.ts"), join("drafts", "store.ts")]);
  });
});
